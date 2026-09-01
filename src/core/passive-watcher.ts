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
// ── 本文件的角色:单任务门面 ──────────────────────────────────────────
// 实现拆成了六层,各自可单独替换与测试;本文件只是**「只盯一个页面」那种用法的便捷入口**:
//   · watch-host.ts      连接层 —— 一台浏览器一条连接(与任务无关)
//   · watch-window.ts    窗口层 —— 我们自己那扇窗的开/最小化/顶回满速/关(与任务无关)
//   · window-pool.ts     窗口池 —— 三态(活跃/空转/释放)、租约引用计数、Belady 置换
//   · watch-download.ts  下载捕获 —— per-target Fetch,只圈自己的字节
//   · watch-task.ts      任务层 —— 采什么、和上一轮比、变了怎么说、记到哪(与窗口无关)
//   · watch-scheduler.ts 调度层 —— 谁先到点谁先跑,限并发,自动续期
//   · watch-manager.ts   多任务引擎 —— 连接共享 + 装配 + 一轮的完整流程
//
// **一轮该怎么跑,只写在 watch-manager 里一处。** 本文件不再自己排 setTimeout、自己借还窗口 ——
// 那会变成第二份同样的流程,两份迟早各自演化到不一致(而症状是「单任务和多任务表现不一样」,
// 极难查)。所以这里是一个真正的薄壳:开一个只有一个任务的 manager,任务 id 固定为 `default`。
// 类名与构造签名保持不变,现有那几个 verify 脚本因此一字不改仍然适用。
import type { ExternalBrowserConfig } from './macro-types';
import type { WatchDownloadConfig, WatchDownloadInfo } from './watch-download';
import type { WatchStatus, WatchTaskOptions } from './watch-task';
import { WatchManager } from './watch-manager';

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

/** 单任务门面固定用这个任务 id(也是窗口池的槽位键) */
const TASK_ID = 'default';

/** 只盯一个页面时的便捷入口。要同时盯多个,直接用 WatchManager */
export class PassiveWatcher {
    private readonly opts: WatchOptions;
    private readonly manager = new WatchManager();

    constructor(opts: WatchOptions) {
        this.opts = opts;
    }

    /** 当前状态。已停止(含被自己收尾)时返回最后一次快照,而不是凭空抹成空白 */
    getStatus(): WatchStatus {
        return (
            this.manager.status(TASK_ID) ?? {
                running: false,
                rounds: 0,
                changes: 0,
                consecutiveErrors: 0,
                lastError: null,
                lastRowCount: 0,
                consecutiveEmpty: 0,
            }
        );
    }

    /** 连接浏览器、开出自己的窗口并开始轮询。失败抛中文可读 Error */
    async start(): Promise<void> {
        if (this.getStatus().running) {
            throw new Error('监听已经在运行中。');
        }
        await this.manager.start({ id: TASK_ID, ...this.opts });
    }

    /** 停止监听:只关我们自己开的窗口,用户的浏览器与页面原样保留 */
    async stop(): Promise<void> {
        await this.manager.stopAll();
    }
}
