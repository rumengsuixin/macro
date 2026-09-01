// 旁路监听 · 多任务引擎:一台浏览器一条连接,上面同时盯若干个页面。
//
// ── 它相对「单任务门面」多做的三件事 ──────────────────────────────────
// ① **连接共享** —— 同一台浏览器(同一个 provider + 环境编号)只连一次,N 个任务共用。
//    每个任务各连一条的代价不只是慢:对方是用户正在用的浏览器,连上去就是一次可见的外部介入,
//    连 N 次就是 N 次;而 verify-watch-multi 已经实测过一条连接开多扇窗各自满速,没有必要多连。
//    最后一个任务停掉时才断开 —— 引用计数在这里,不在连接层(连接层不该知道任务是什么)。
// ② **限并发** —— 交给 watch-scheduler:两个任务同时到点时排队,不产生瞬时尖峰。
// ③ **各记各的** —— 每个任务一个输出目录 `watch/<任务id>/`,下载子目录也各自隔离。
//    共用一个目录会让不同任务下载的同名文件互相去重掉,而那是**静默丢文件**。
//
// ── 一处与设计稿的偏离,说清楚 ────────────────────────────────────────
// 设计稿写「槽位预算全局共享,跨浏览器环境也抢同一份」。这里的实现是:
// **并发闸是全局的**(同一瞬间最多几个任务在采,峰值受它约束),
// 而**窗口上限按浏览器各算一份**(一个 WindowPool 只管得了自己那台浏览器上的窗)。
// 同时监听两台浏览器时,窗口峰值因此是两份上限之和而非一份。
// 不做全局窗口预算是因为:跨池置换要在「关掉另一台浏览器上的窗」和「本池超限」之间选,
// 而前者对那个任务是静默丢一轮数据,收益(省几十兆内存)远不抵代价。
// 真需要压总量时,调小并发闸比调小窗口上限更直接。
//
// ── 底线一个字不动 ────────────────────────────────────────────────────
// noDefaults · target 级焦点模拟 · 只关自己开的窗 · 永不调 provider 的 stop() ——
// 这些都在下层(watch-host / watch-window),本层只做装配,不碰它们。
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
import { WatchScheduler } from './watch-scheduler';
import { logInfo, logError } from './logger';

/** 起一个监听任务要交代的全部事情 */
export interface WatchTaskSpec extends WatchTaskOptions {
    /** 任务 id。同时也是窗口池的槽位键与输出目录名,须唯一 */
    id: string;
    /** 怎么拿到浏览器。旁路监听应当用 `adspower-attach` 这类**接管型** provider */
    external: ExternalBrowserConfig;
    /** 轮询间隔(毫秒)。低于 1000 会被抬到 1000——盯得太紧既无意义又像攻击 */
    intervalMs: number;
    /** 下载捕获(可选)。不配 = 完全不碰下载 */
    download?: WatchDownloadConfig;
    /** 捕获到一个下载文件时回调 */
    onDownload?: (info: WatchDownloadInfo) => void;
}

export interface WatchManagerOptions {
    /** 同一瞬间最多几个任务在采,缺省 2。这是全局峰值闸 */
    concurrency?: number;
    /** 单台浏览器上最多留几扇监听窗口,缺省走窗口池自己的缺省值 */
    capacity?: number;
}

/** 轮询间隔下限:盯得比这还紧既无意义又像攻击 */
const MIN_INTERVAL_MS = 1000;
/** 没填间隔时的缺省 */
const DEFAULT_INTERVAL_MS = 5000;

/** 一台浏览器:一条连接 + 一个窗口池 + 挂在上面的任务 */
interface HostEntry {
    key: string;
    host: WatchHost;
    pool: WindowPool;
    /** 挂在这台浏览器上的任务 id。空了才断开连接 —— 这就是引用计数 */
    tasks: Set<string>;
}

/** 一个正在跑的任务 */
interface RunningTask {
    spec: WatchTaskSpec;
    task: WatchTask;
    hostKey: string;
    /** 下载捕获的把手。窗口一重建就得换成新的,还要用它判「现在不能回收」 */
    download: WatchDownloadCapture | null;
    /** 下次到点的绝对时间。窗口池据此判断「这扇窗要闲多久,值不值得收走」 */
    nextDueAt: number;
    /** 正在收尾(避免自停与手动停重入) */
    stopping: boolean;
}

/**
 * 同一台浏览器的判据。
 * 用「怎么找到它」的那几项拼键:同一个 AdsPower 环境编号 = 同一台浏览器;
 * 手动端点则以端点为准。故意**不**把 closeOnFinish 之类的行为开关算进去 ——
 * 那不改变「是哪台浏览器」,算进去只会让本该共享的连接分裂成两条。
 */
export function hostKeyOf(ext: ExternalBrowserConfig): string {
    const e = ext as unknown as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    return [s(e.provider), s(e.apiBase), s(e.profileId), s(e.endpoint)].join('|');
}

/** 一个空状态:任务从没跑过、或已被清掉时给 UI 的兜底 */
function blankStatus(): WatchStatus {
    return {
        running: false,
        rounds: 0,
        changes: 0,
        consecutiveErrors: 0,
        lastError: null,
        lastRowCount: 0,
        consecutiveEmpty: 0,
    };
}

export class WatchManager {
    private readonly opts: WatchManagerOptions;
    private readonly scheduler: WatchScheduler;
    private readonly hosts = new Map<string, HostEntry>();
    private readonly tasks = new Map<string, RunningTask>();
    /**
     * 停掉之后最后一次的状态。UI 的任务列表要能显示「跑过 47 轮、3 次变化,现已停止」——
     * 一停就把状态抹成空白,等于让用户刚看到的数字凭空消失。
     */
    private readonly lastStatus = new Map<string, WatchStatus>();

    constructor(opts: WatchManagerOptions = {}) {
        this.opts = opts;
        this.scheduler = new WatchScheduler({ concurrency: opts.concurrency });
    }

    /** 正在跑的任务 id */
    runningIds(): string[] {
        return [...this.tasks.keys()];
    }

    isRunning(id: string): boolean {
        return this.tasks.has(id);
    }

    /** 某个任务的状态。跑过又停了的返回最后一次的快照;从没跑过的返回 null */
    status(id: string): WatchStatus | null {
        const rt = this.tasks.get(id);
        if (rt) {
            return { ...rt.task.status };
        }
        const last = this.lastStatus.get(id);
        return last ? { ...last } : null;
    }

    /** 全部见过的任务的状态(在跑的 + 跑过的),给面板的任务列表用 */
    list(): Array<{ id: string; status: WatchStatus }> {
        const ids = new Set<string>([...this.tasks.keys(), ...this.lastStatus.keys()]);
        return [...ids].map((id) => ({ id, status: this.status(id) ?? blankStatus() }));
    }

    /** 窗口占用现状,给面板显示「资源花在哪」 */
    poolStats(): Array<{ host: string; total: number; active: number; idle: number }> {
        return [...this.hosts.values()].map((h) => {
            const s = h.pool.stats();
            return { host: h.key, total: s.total, active: s.active, idle: s.idle };
        });
    }

    /**
     * 起一个任务:连上(或复用)浏览器 → 先借还一次窗验明能开出来 → 进调度。
     * 失败抛中文可读 Error,且**不留半开的连接与窗口**。
     */
    async start(spec: WatchTaskSpec): Promise<void> {
        if (this.tasks.has(spec.id)) {
            throw new Error('监听任务「' + spec.id + '」已经在运行中。');
        }
        const hostKey = hostKeyOf(spec.external);
        const entry = await this.acquireHost(hostKey, spec.external);

        const rt: RunningTask = {
            spec,
            task: new WatchTask(spec),
            hostKey,
            download: null,
            nextDueAt: Date.now(),
            stopping: false,
        };
        this.tasks.set(spec.id, rt);
        entry.tasks.add(spec.id);

        try {
            // 先借一次再立刻还回去:窗口开不出来必须**在启动时就报出去**(面板要当场说清失败原因),
            // 而不是变成第一轮里一条「采集失败」。借到的这扇窗随即被第一轮复用,不会多开。
            (await entry.pool.acquire(this.leaseRequest(rt))).release();
        } catch (err) {
            this.tasks.delete(spec.id);
            entry.tasks.delete(spec.id);
            await this.releaseHost(hostKey);
            throw err;
        }

        rt.task.status.running = true;
        this.lastStatus.delete(spec.id);
        this.scheduler.add(spec.id, this.intervalOf(rt), () => this.tick(spec.id));
        this.scheduler.start();
        logInfo(
            '旁路监听:任务「' + spec.id + '」已就绪,目标 ' + spec.url +
                ',间隔 ' + this.intervalOf(rt) + ' 毫秒。'
        );
    }

    /** 停一个任务:注销调度 → 关掉它那扇窗 → 若这台浏览器上再无任务则断开连接 */
    async stop(id: string): Promise<void> {
        const rt = this.tasks.get(id);
        if (!rt) {
            return; // 幂等:没在跑也算停住了
        }
        if (rt.stopping) {
            return;
        }
        rt.stopping = true;
        this.scheduler.remove(id);
        rt.task.status.running = false;
        this.lastStatus.set(id, { ...rt.task.status });
        this.tasks.delete(id);
        rt.download = null;

        const entry = this.hosts.get(rt.hostKey);
        if (entry) {
            entry.tasks.delete(id);
            // 只关**这个任务**那一扇窗;同一台浏览器上别的任务的窗一扇都不碰。
            await entry.pool.closeSlot(id).catch(() => undefined);
        }
        await this.releaseHost(rt.hostKey);
    }

    /** 全停。用户点「全部停止」或程序退出时走这里 */
    async stopAll(): Promise<void> {
        this.scheduler.stop();
        for (const id of [...this.tasks.keys()]) {
            await this.stop(id).catch(() => undefined);
        }
        // 兜底:正常路径上 releaseHost 已经把连接收干净了,这里防止异常路径留下半开的连接。
        for (const key of [...this.hosts.keys()]) {
            await this.closeHost(key).catch(() => undefined);
        }
    }

    // ── 连接的取用与归还(引用计数就在这两个函数里)──────────────────

    private async acquireHost(key: string, external: ExternalBrowserConfig): Promise<HostEntry> {
        const exist = this.hosts.get(key);
        if (exist) {
            return exist; // 同一台浏览器只连一次
        }
        const host = new WatchHost({
            external,
            // 用户随时可能把整个浏览器/环境关掉。不收尾的话,挂在它上面的每个任务都会
            // 每轮抛同一个连接错误,一路刷到他自己发现;这里一次性把这台机器上的任务全收掉。
            onDisconnected: () => void this.onHostLost(key),
        });
        await host.connect();
        const entry: HostEntry = {
            key,
            host,
            pool: new WindowPool(host, { capacity: this.opts.capacity }),
            tasks: new Set(),
        };
        this.hosts.set(key, entry);
        return entry;
    }

    /** 这台浏览器上还有任务就留着连接,一个不剩才断开 */
    private async releaseHost(key: string): Promise<void> {
        const entry = this.hosts.get(key);
        if (!entry || entry.tasks.size > 0) {
            return;
        }
        await this.closeHost(key);
    }

    private async closeHost(key: string): Promise<void> {
        const entry = this.hosts.get(key);
        if (!entry) {
            return;
        }
        this.hosts.delete(key);
        // 顺序:先关窗再断连 —— 关窗要经浏览器级 CDP 会话发命令,断连之后就发不出去了。
        await entry.pool.closeAll().catch(() => undefined);
        await entry.host.close().catch(() => undefined);
    }

    /** 浏览器/环境被用户关掉了:把挂在它上面的任务全部收尾,并各报一句原因 */
    private async onHostLost(key: string): Promise<void> {
        const entry = this.hosts.get(key);
        if (!entry) {
            return;
        }
        const affected = [...entry.tasks];
        for (const id of affected) {
            this.tasks
                .get(id)
                ?.spec.onError?.(
                    '与浏览器的连接已断开(通常是你关掉了这个浏览器或 AdsPower 环境),监听已结束。'
                );
            await this.stop(id).catch(() => undefined);
        }
        await this.closeHost(key).catch(() => undefined);
    }

    // ── 一轮 ────────────────────────────────────────────────────────

    private intervalOf(rt: RunningTask): number {
        return Math.max(MIN_INTERVAL_MS, Math.floor(rt.spec.intervalMs || 0) || DEFAULT_INTERVAL_MS);
    }

    /** 每轮向池子借窗时要交代的事。策略字段每轮重算 —— 用户可能中途改了配置 */
    private leaseRequest(rt: RunningTask): LeaseRequest {
        return {
            key: rt.spec.id,
            url: rt.spec.url,
            allowRecycle: rt.task.allowRecycle,
            nextDueAt: () => rt.nextDueAt,
            // 下载还有字节没落完盘时不能收窗口,否则文件会残,而且残得不报错。
            busy: () => rt.download?.isBusy() ?? false,
            onCreate: async (win: WatchWindow) => {
                // 下载捕获挂在 per-target 的 CDP 会话上,窗口一重建就作废,必须重新挂 ——
                // 漏了这一步的表现是「回收之后下载再也抓不到」,而且不报错。
                // 没配 download 时连 Fetch 域都不开。
                if (rt.spec.download) {
                    rt.download = await enableDownloadCapture(
                        win.session,
                        rt.spec.download,
                        rt.spec.onDownload
                    );
                }
            },
        };
    }

    /** 一轮:看窗口死活 → 借窗 → 交给任务去采 → 还窗 → 回收闲置窗口。排下一轮由调度器负责 */
    private async tick(id: string): Promise<void> {
        const rt = this.tasks.get(id);
        const entry = rt ? this.hosts.get(rt.hostKey) : undefined;
        if (!rt || !entry || rt.stopping) {
            return;
        }
        const health = entry.pool.inspect(id);
        if (health === 'closed-active') {
            // 用户关掉的是一扇**正显示着目标页**的窗口 —— 那是「我不想再监听这个了」的表达,
            // 安静收掉**这一个**任务,同一台浏览器上别的任务照跑。
            logInfo('旁路监听:任务「' + id + '」的监听窗口已被关闭,停止该任务。');
            await this.stop(id);
            return;
        }
        if (health === 'closed-idle') {
            // 关掉的是一张被我们回收成空白页的窗 —— 那只是随手收拾桌面,与监听意图无关。
            // 因此只让槽位作废,任务照跑。
            logInfo('旁路监听:任务「' + id + '」空转中的窗口被关掉了,本轮重开一扇继续监听。');
        }

        let lease;
        try {
            lease = await entry.pool.acquire(this.leaseRequest(rt));
        } catch (err) {
            // 开窗失败(浏览器正在关、CDP 一时不通)与单轮采集失败同性质:报告并继续下一轮。
            // 真断连了自有 host 的 disconnected 负责收尾。
            const msg = err instanceof Error ? err.message : String(err);
            logError('旁路监听:任务「' + id + '」这一轮没能取得监听窗口(将继续下一轮):' + msg);
            rt.spec.onError?.(msg);
            rt.nextDueAt = Date.now() + this.intervalOf(rt);
            return;
        }
        try {
            await rt.task.runOnce(lease.window.page, { mustNavigate: lease.mustNavigate });
        } finally {
            lease.release();
        }
        // 先记下次到点时间再回收:池子算「这扇窗要闲多久」全靠它,晚一步就永远算成「马上要用」。
        rt.nextDueAt = Date.now() + this.intervalOf(rt);
        await entry.pool.reclaim().catch(() => undefined);
    }
}
