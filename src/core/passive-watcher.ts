// 旁路监听:在用户**正在使用**的浏览器里额外监听某个页面的数据变化,而用户全程无感。
//
// ── 「无感」的定义(整个模块的设计约束都从这里推出来)──────────────────
// 要区分两种「有感」:
//   · 干扰型 —— 动了用户正在用的东西:抢焦点、改他的页面、劫持他的下载。**绝对不允许**。
//   · 明示型 —— 工具开了自己的窗口,用户看得见但不受影响。**可以接受**,和开个第二浏览器没差别。
// 本模块只消除前者。它不做「完全隐形」——那需要无头/离屏,而用户的登录态就在这个浏览器里,
// 离开它就得重新登录,反而更打扰人。
//
// ── 为什么必须自己开窗口,而不是复用用户已打开的标签页 ─────────────────
// 被监听的页**未必**是用户打开着的(用户提过的「主动 / 被动」之分):
//   · 被动:那个页恰好开着 → 但我们仍不能用它 —— 在用户的页上导航/翻页就是干扰型有感。
//   · 主动:那个页根本没开 → 只能自己开。
// 两种情形归一到同一条路:**永远开自己的窗口**。这样行为可预测,也不必去猜用户开了什么。
//
// ── 三个反直觉的实测结论(都已由 scripts/verify-* 钉死,别照直觉改回去)──
// ① 连接必须带 `noDefaults: true`。否则 Playwright 会给这个「别人的浏览器」套上它那套默认设置,
//    连带把**用户自己的下载**劫持到我们指定的目录 —— 那是比抢焦点更严重的干扰。(在 watch-host.ts)
// ② 但 `noDefaults` 是 **browser 级**的,它把焦点模拟对所有 target 一并关掉,于是我们那个后台窗口
//    会被 Chrome 当后台页降级:定时器降到 1 次/秒、requestAnimationFrame 直接停摆(实测 5/50 次、rAF 0 次)。
//    解法是 `Emulation.setFocusEmulationEnabled` 恰好是 **target 级**的 ——
//    只对我们自己的窗口开,工具窗口恢复满速(50/50、rAF 301),用户页纹丝不动(仍 5/50、rAF 0)。
//    实测见 scripts/verify-watcher-focus-scope.mjs。(在 watch-window.ts)
// ③ 收尾只关**我们自己开的那个 target**,并且**永不调用 provider 的 stop()** ——
//    浏览器是用户的,关掉它是越界。配套的 `adspower-attach` provider 的 stop() 本身也是空操作。
//
// ── 本文件的角色:门面 ────────────────────────────────────────────────
// 实现拆成了四层,各自可单独替换与测试;本文件只做**装配与节奏**:
//   · watch-host.ts     连接层 —— 一台浏览器一条连接(与任务无关)
//   · watch-window.ts   窗口层 —— 我们自己那扇窗的开/最小化/顶回满速/关(与任务无关)
//   · watch-download.ts 下载捕获 —— per-target Fetch,只圈自己的字节
//   · watch-task.ts     任务层 —— 采什么、和上一轮比、变了怎么说、记到哪(与窗口无关)
// 拆分的目的不是好看:第 4 步的窗口池要在**任务还活着时把窗口收走再重建**,
// 第 5 步要**多个任务共用一条连接**;窗口和连接只要还是任务的私有字段,那两件事就无从谈起。
// 类名与构造签名保持不变,现有 5 个 verify 脚本因此一字不改仍然适用。
import type { ExternalBrowserConfig } from './macro-types';
import { WatchHost } from './watch-host';
import { WatchWindow } from './watch-window';
import { enableDownloadCapture, type WatchDownloadConfig, type WatchDownloadInfo } from './watch-download';
import { WatchTask, type WatchStatus, type WatchTaskOptions } from './watch-task';
import { logInfo } from './logger';

export type { WatchRefreshMode, WatchStatus } from './watch-task';

export interface WatchOptions extends WatchTaskOptions {
    /** 怎么拿到浏览器。旁路监听应当用 `adspower-attach` 这类**接管型** provider */
    external: ExternalBrowserConfig;
    /** 轮询间隔(毫秒)。低于 1000 会被抬到 1000——盯得太紧既无意义又像攻击 */
    intervalMs: number;
    /**
     * 下载捕获(可选)。不配 = 完全不碰下载。
     *
     * 监听窗口触发的下载,字节由我们在响应阶段自己接走存到 `dir`,并且**不会落进用户的下载目录**。
     * 细节与实测结论见 watch-download.ts。
     */
    download?: WatchDownloadConfig;
    /** 捕获到一个下载文件时回调 */
    onDownload?: (info: WatchDownloadInfo) => void;
}

/** 轮询间隔下限:盯得比这还紧既无意义又像攻击 */
const MIN_INTERVAL_MS = 1000;
/** 没填间隔时的缺省 */
const DEFAULT_INTERVAL_MS = 5000;

export class PassiveWatcher {
    private readonly opts: WatchOptions;
    private readonly task: WatchTask;
    private host: WatchHost | null = null;
    private window: WatchWindow | null = null;
    private timer: NodeJS.Timeout | null = null;
    private stopped = false;

    constructor(opts: WatchOptions) {
        this.opts = opts;
        this.task = new WatchTask(opts);
    }

    getStatus(): WatchStatus {
        return { ...this.task.status };
    }

    /** 连接浏览器、开出自己的窗口并开始轮询。失败抛中文可读 Error */
    async start(): Promise<void> {
        if (this.task.status.running) {
            throw new Error('监听已经在运行中。');
        }
        this.host = new WatchHost({
            external: this.opts.external,
            // 用户随时可能把整个浏览器/环境关掉。不收尾的话,之后每一轮都会抛同一个连接错误,
            // 一路刷到他自己发现并点停止;这里一次性收尾并说明原因。
            onDisconnected: () => {
                this.opts.onError?.(
                    '与浏览器的连接已断开(通常是你关掉了这个浏览器或 AdsPower 环境),监听已结束。'
                );
                void this.stop();
            },
        });
        await this.host.connect();

        this.window = await WatchWindow.open(this.host, this.opts.url);
        // 下载捕获是可选项:没配 download 时连 Fetch 域都不开。
        if (this.opts.download) {
            await enableDownloadCapture(this.window.session, this.opts.download, this.opts.onDownload);
        }

        this.task.status.running = true;
        this.stopped = false;
        logInfo(`旁路监听:已就绪,目标 ${this.opts.url},间隔 ${this.effectiveInterval()} 毫秒。`);

        // 立刻跑一轮拿基线,而不是干等一个间隔
        void this.tick();
    }

    /** 停止监听:只关我们自己开的窗口,用户的浏览器与页面原样保留 */
    async stop(): Promise<void> {
        this.stopped = true;
        this.task.status.running = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        // 顺序:先关窗再断连 —— 关窗要经浏览器级 CDP 会话发命令,断连之后就发不出去了。
        if (this.window) {
            await this.window.close();
            this.window = null;
        }
        if (this.host) {
            await this.host.close();
            this.host = null;
        }
    }

    private effectiveInterval(): number {
        return Math.max(MIN_INTERVAL_MS, Math.floor(this.opts.intervalMs || 0) || DEFAULT_INTERVAL_MS);
    }

    /** 排下一轮。用 setTimeout 链而非 setInterval:避免上一轮没跑完就叠下一轮 */
    private schedule(): void {
        if (this.stopped) {
            return;
        }
        this.timer = setTimeout(() => void this.tick(), this.effectiveInterval());
    }

    /** 一轮:确认窗口还在 → 交给任务去采 → 排下一轮。采集本身的异常由任务内部消化,不会外抛 */
    private async tick(): Promise<void> {
        if (this.stopped || !this.window) {
            return;
        }
        if (this.window.isClosed()) {
            // 用户手动关掉了我们的窗口 —— 视为「他不想再监听了」,安静收尾,不自作主张重开。
            logInfo('旁路监听:监听窗口已被关闭,停止监听。');
            await this.stop();
            return;
        }
        await this.task.runOnce(this.window.page);
        this.schedule();
    }
}
