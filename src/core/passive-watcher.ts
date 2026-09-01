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
//   · window-pool.ts    窗口池 —— 三态(活跃/空转/释放)、租约引用计数、Belady 置换
//   · watch-download.ts 下载捕获 —— per-target Fetch,只圈自己的字节
//   · watch-task.ts     任务层 —— 采什么、和上一轮比、变了怎么说、记到哪(与窗口无关)
// 拆分的目的不是好看:窗口池要在**任务还活着时把窗口收走再重建**,
// 第 5 步要**多个任务共用一条连接**;窗口和连接只要还是任务的私有字段,那两件事就无从谈起。
// 类名与构造签名保持不变,现有 5 个 verify 脚本因此一字不改仍然适用。
//
// ── 窗口不再「开着不动」,而是**按轮租用** ────────────────────────────
// 门面每轮向池子借一扇窗,采完就还。间隔够长时,池子会在两轮之间把页面降成 about:blank
// 甚至整个关掉,到点再重建 —— 对每轮本来就要重新导航的任务,这是零时间成本的内存回收。
// 由此带来两处**有意的行为变化**:
//   · 用户关掉一扇**正显示着目标页**的监听窗口 = 他不想再监听了,照旧收尾;
//     关掉一扇**已被回收成空白页**的窗口,则只是随手收拾桌面,监听继续(下一轮重开一扇)。
//   · 采不采集前先导航,不再只看 refresh —— 窗口刚从空转唤回时,refresh: none 也必须导航一次,
//     否则就是对着空白页采集,得到 0 行,而 0 行与「数据真的空了」长得一模一样。
import type { ExternalBrowserConfig } from './macro-types';
import { WatchHost } from './watch-host';
import type { WatchWindow } from './watch-window';
import { WindowPool, type LeaseRequest } from './window-pool';
import {
    enableDownloadCapture,
    type WatchDownloadCapture,
    type WatchDownloadConfig,
    type WatchDownloadInfo,
} from './watch-download';
import { WatchTask, type WatchStatus, type WatchTaskOptions } from './watch-task';
import { logInfo, logError } from './logger';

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
/** 本门面只跑一个任务,故池子里固定用这一个键。第 5 步换成真正的任务 id */
const TASK_KEY = 'default';

export class PassiveWatcher {
    private readonly opts: WatchOptions;
    private readonly task: WatchTask;
    private host: WatchHost | null = null;
    private pool: WindowPool | null = null;
    /** 下载捕获的把手。窗口一重建就得换成新的,还要用它判「现在不能回收」 */
    private download: WatchDownloadCapture | null = null;
    /** 下次到点的绝对时间。窗口池据此判断「这扇窗要闲多久,值不值得收走」 */
    private nextDueAt = Date.now();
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

        this.pool = new WindowPool(this.host);
        this.nextDueAt = Date.now();
        // 先借一次再立刻还回去:窗口开不出来必须**在启动时就报出去**(面板要当场说清失败原因),
        // 而不是变成第一轮里一条「采集失败」。借到的这扇窗随即被第一轮复用,不会多开。
        (await this.pool.acquire(this.leaseRequest())).release();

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
        if (this.pool) {
            await this.pool.closeAll();
            this.pool = null;
        }
        this.download = null;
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

    /** 每轮向池子借窗时要交代的事。策略字段每轮重算 —— 用户可能中途改了配置 */
    private leaseRequest(): LeaseRequest {
        return {
            key: TASK_KEY,
            url: this.opts.url,
            allowRecycle: this.task.allowRecycle,
            nextDueAt: () => this.nextDueAt,
            // 下载还有字节没落完盘时不能收窗口,否则文件会残,而且残得不报错。
            busy: () => this.download?.isBusy() ?? false,
            onCreate: async (win: WatchWindow) => {
                // 下载捕获挂在 per-target 的 CDP 会话上,窗口一重建就作废,必须重新挂 ——
                // 漏了这一步的表现是「回收之后下载再也抓不到」,而且不报错。
                // 没配 download 时连 Fetch 域都不开。
                if (this.opts.download) {
                    this.download = await enableDownloadCapture(
                        win.session,
                        this.opts.download,
                        this.opts.onDownload
                    );
                }
            },
        };
    }

    /** 一轮:看窗口死活 → 借窗 → 交给任务去采 → 还窗 → 排下一轮 → 回收闲置窗口 */
    private async tick(): Promise<void> {
        if (this.stopped || !this.pool) {
            return;
        }
        const health = this.pool.inspect(TASK_KEY);
        if (health === 'closed-active') {
            // 用户关掉的是一扇**正显示着目标页**的窗口 —— 那是「我不想再监听了」的表达,
            // 安静收尾,不自作主张重开。
            logInfo('旁路监听:监听窗口已被关闭,停止监听。');
            await this.stop();
            return;
        }
        if (health === 'closed-idle') {
            // 关掉的是一张被我们回收成空白页的窗 —— 那只是随手收拾桌面,与监听意图无关。
            // 因此只让槽位作废,任务照跑。
            logInfo('旁路监听:空转中的监听窗口被关掉了,本轮重开一扇继续监听。');
        }

        let lease;
        try {
            lease = await this.pool.acquire(this.leaseRequest());
        } catch (err) {
            // 开窗失败(浏览器正在关、CDP 一时不通)与单轮采集失败同性质:报告并继续下一轮。
            // 真断连了自有 host 的 disconnected 负责收尾。
            const msg = err instanceof Error ? err.message : String(err);
            logError(`旁路监听:这一轮没能取得监听窗口(将继续下一轮):${msg}`);
            this.opts.onError?.(msg);
            this.scheduleNext();
            return;
        }
        try {
            await this.task.runOnce(lease.window.page, { mustNavigate: lease.mustNavigate });
        } finally {
            lease.release();
        }
        this.scheduleNext();
        // 排完下一轮再回收:此时 nextDueAt 已是新值,池子才算得准「这扇窗要闲多久」。
        await this.pool.reclaim().catch(() => undefined);
    }

    /** 记下下次到点时间(窗口池的回收判据全靠它)并排队 */
    private scheduleNext(): void {
        this.nextDueAt = Date.now() + this.effectiveInterval();
        this.schedule();
    }
}
