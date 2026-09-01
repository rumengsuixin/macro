// 旁路监听 · 窗口池:窗口是**租来的**,不是任务的财产。
//
// 任务只在 tick 的那几秒需要窗口,两次 tick 之间它什么都不需要 —— 一个 10 分钟采一次的任务
// 却整整占着一个完整页面的内存,这笔账在多任务下会直接把用户的浏览器压垮。
// 故这里按「借 / 还 / 降级 / 置换」管窗口,任务只在需要时借。
//
// ── 三态,而非两态 ────────────────────────────────────────────────────
//   · 活跃 —— 完整页面。回到可用零成本。
//   · 空转 —— 导航到 about:blank,只剩一个近乎空的 renderer。回来要一次 goto。
//   · 释放 —— Target.closeTarget,占用归零(任务栏图标也一并消失)。
//             回来要 createTarget + goto + 最小化 + 焦点模拟。
// 关键:**空转的重建成本 = 一次 goto**,而 `refresh: reload` 的任务本来每轮就要付这个 goto,
// 对它们「活跃 → 空转」是净赚。
//
// ── 置换用 Belady 最优,不用 LRU ──────────────────────────────────────
// 一般缓存要用 LRU 去猜未来,而这里未来是**已知的**:每个任务的间隔固定,下次到点时间算得出来。
// 于是直接按「下次到点最远」置换 —— 这就是理论最优的 Belady 置换,真实系统里难得用得上。
//
// ── 判据是「闲置时长 vs 重建成本」,不是「有没有在用」 ─────────────────
// 任务间隔 10 秒而重建要 3 秒时立刻释放,等于把 30% 的时间烧在重建上。故两级阈值都由
// **启动时实测**的重建耗时推出来(并打进日志供调优),而不是拍一个固定秒数。
//
// ⚠ 与设计稿的一处**有意偏离**:设计稿写「tick 一结束无条件降空转」,这里改成
//   「离下次到点还有 idleThreshold 以上才降」。理由有三,都不是审美:
//     ① 间隔只有一两秒时,页面刚 blank 掉就要重新 goto,内存根本来不及归还,
//        白白多付一次导航 —— 那个「净赚」的前提(闲置时间足够长)不成立。
//     ② 窗口一直是 about:blank,用户点开监听窗口只看得到空白页,
//        「随时可以点开看看在监听什么」这条明示型无感的好处就没了。
//     ③ 现有回归断言正是用「窗口 URL 含目标地址」来找我们的窗口的 ——
//        无条件 blank 会让它随机找不到。断言会飘,恰恰说明这个行为用户看得见。
//   缺省 10 秒以上的间隔才降空转,2 分钟以上才真正释放(否则任务栏图标每分钟闪一次,
//   那也是一种打扰),两者都随实测重建成本上浮。
import type { WatchHost } from './watch-host';
import { WatchWindow } from './watch-window';
import { logInfo, logError } from './logger';

/** 槽位状态。「释放」不是状态而是槽位不存在了,故这里只有两个 */
export type SlotState = 'active' | 'idle';

/** 借一扇窗时要告诉池子的事 */
export interface LeaseRequest {
    /** 借窗的任务标识。第 5 步是任务 id,现在门面固定传一个 */
    key: string;
    /** 这个任务要看哪一页(新建窗口时直接开在这个地址上) */
    url: string;
    /**
     * 这个任务的窗口**可不可以被回收**。
     * 判据不是「refresh 是不是 reload」,而是「页面当前状态能不能只凭 URL 重建出来」——
     * 累积型(推送 append 的告警流/聊天)、瞬时事件(几秒即消失的弹窗)、
     * 状态不在 URL 里(筛选条件/tab/滚动懒加载)这三类,重建 = 静默丢数据。
     * 程序判断不了业务语义,故由调用方给答案,缺省取不安全的那一侧(不回收)。
     */
    allowRecycle: boolean;
    /** 这个任务下次到点的绝对时间(毫秒时间戳)。Belady 置换与闲置判据都用它 */
    nextDueAt?: () => number;
    /**
     * 这个槽位现在是不是「忙」。忙的槽位一律不回收 ——
     * 典型是下载捕获还有字节没落完盘:此时把窗口 blank 掉,那个文件就残了。
     */
    busy?: () => boolean;
    /**
     * 新窗口刚建好时的装配钩子(只在**真的新建了窗口**时调用)。
     * 下载捕获挂在 per-target 的 CDP 会话上,窗口一重建就得重新挂 —— 忘了这件事的表现是
     * 「回收之后下载就再也抓不到了」,而且不报错。
     */
    onCreate?: (win: WatchWindow) => Promise<void>;
}

/** 一次租约 */
export interface Lease {
    /** 这一轮可以用的窗口 */
    window: WatchWindow;
    /**
     * 这扇窗的内容**接不上**上一轮(新建的,或刚从 about:blank 唤回),
     * 调用方必须导航一次才能采到东西。`refresh: none` 的任务也必须听这一条 ——
     * 不然它会对着一张空白页采集,得到 0 行,而 0 行和「数据真的空了」长得一模一样。
     */
    mustNavigate: boolean;
    /** 还窗。幂等 —— 重复调用不会把引用计数扣穿 */
    release(): void;
}

export interface WindowPoolOptions {
    /** 同时最多留几扇窗。超了才置换;不可回收的窗口占满时宁可超出也不丢数据 */
    capacity?: number;
    /** 空转阈值 = 实测重建耗时 × 此系数(与下面的地板取大) */
    idleFactor?: number;
    /** 释放阈值 = 实测重建耗时 × 此系数(与下面的地板取大) */
    releaseFactor?: number;
    /** 空转阈值地板:间隔比这还短就一直保持活跃(见文件头的偏离说明) */
    minIdleGapMs?: number;
    /** 释放阈值地板:低于此值不真正关窗,免得任务栏图标反复闪 */
    minReleaseGapMs?: number;
    /** 开窗方式。仅自检注入假窗口用,生产恒为缺省 */
    opener?: (host: WatchHost, url: string) => Promise<WatchWindow>;
}

interface Slot {
    key: string;
    win: WatchWindow;
    state: SlotState;
    /** 引用计数。**不能用状态位**:同一槽位可能被同一任务的重入 tick 借第二次,
     *  用布尔位会被后释放的那次错误地标成「空闲」,于是窗口在使用中被回收 */
    leases: number;
    /** 这扇窗有没有被我们回收过(用于区分「用户关掉了活跃窗口」和「关掉了一张空白页」) */
    recycled: boolean;
    allowRecycle: boolean;
    nextDueAt: () => number;
    busy: () => boolean;
}

/** 槽位当前的死活。给调用方区分「用户关掉了正在监听的窗口」与「关掉了一张空转的空白页」 */
export type SlotHealth =
    /** 没有这个槽位(还没建,或已被释放) */
    | 'none'
    /** 槽位在,窗口活着 */
    | 'alive'
    /** 用户关掉了一扇**正显示着目标页**的窗口 —— 那是「我不想再监听了」的表达 */
    | 'closed-active'
    /** 用户关掉了一扇**被我们回收成空白页**的窗口 —— 那只是随手收拾,与监听意图无关 */
    | 'closed-idle';

/** 这扇窗现在是不是停在空白页上(读不到 URL 时按「是」处理:那时更该重新导航一次) */
function isBlank(win: WatchWindow): boolean {
    try {
        const u = win.page.url();
        return !u || u === 'about:blank' || u.startsWith('about:blank');
    } catch {
        return true;
    }
}

/** 没给到点时间时的兜底:当成「马上就要用」,即最保守、最不容易误回收的一侧 */
const DUE_NOW = () => Date.now();
const NOT_BUSY = () => false;

const DEFAULT_CAPACITY = 4;
const DEFAULT_IDLE_FACTOR = 2;
const DEFAULT_RELEASE_FACTOR = 5;
const DEFAULT_MIN_IDLE_GAP_MS = 10000;
const DEFAULT_MIN_RELEASE_GAP_MS = 120000;
/** 还没测出重建耗时时的初值(测一次就被真实值替掉) */
const INITIAL_REBUILD_COST_MS = 1500;
/** 新窗口等首屏加载的上限。等不到不算错 —— 采集自己还有等待,这里只是尽量给个干净起点 */
const HANDLE_LOAD_TIMEOUT_MS = 15000;
/** 回收导航的超时:about:blank 本身是瞬时的,超时只可能是页面在卡 unload */
const BLANK_TIMEOUT_MS = 10000;

/** 一个浏览器上的窗口池。与任务无关 —— 它只认 key、到点时间和「能不能回收」 */
export class WindowPool {
    private readonly host: WatchHost;
    private readonly opts: WindowPoolOptions;
    private readonly slots = new Map<string, Slot>();
    /** 实测的重建耗时。取历次最大值 —— 偏大只是少回收几次,偏小会让每轮都在重建上烧时间 */
    private rebuildCostMs = INITIAL_REBUILD_COST_MS;
    private overCapacityWarned = false;
    /**
     * 正在收尾。收尾会把窗口一扇扇关掉,此时若有一次「降空转」的 goto 还在飞,
     * 它**必然**失败 —— 那不是故障,不该在用户点「停止」时凭空多一条红字。
     */
    private closing = false;

    constructor(host: WatchHost, opts: WindowPoolOptions = {}) {
        this.host = host;
        this.opts = opts;
    }

    /** 空转阈值:离下次到点还有这么久才值得把页面 blank 掉 */
    get idleThresholdMs(): number {
        return Math.max(
            this.rebuildCostMs * (this.opts.idleFactor ?? DEFAULT_IDLE_FACTOR),
            this.opts.minIdleGapMs ?? DEFAULT_MIN_IDLE_GAP_MS
        );
    }

    /** 释放阈值:离下次到点还有这么久才值得把窗口整个关掉 */
    get releaseThresholdMs(): number {
        return Math.max(
            this.rebuildCostMs * (this.opts.releaseFactor ?? DEFAULT_RELEASE_FACTOR),
            this.opts.minReleaseGapMs ?? DEFAULT_MIN_RELEASE_GAP_MS
        );
    }

    /** 现状快照,给日志与自检看 */
    stats(): {
        total: number;
        active: number;
        idle: number;
        leased: number;
        rebuildCostMs: number;
        idleThresholdMs: number;
        releaseThresholdMs: number;
    } {
        let active = 0;
        let idle = 0;
        let leased = 0;
        for (const s of this.slots.values()) {
            if (s.state === 'active') active++;
            else idle++;
            if (s.leases > 0) leased++;
        }
        return {
            total: this.slots.size,
            active,
            idle,
            leased,
            rebuildCostMs: this.rebuildCostMs,
            idleThresholdMs: this.idleThresholdMs,
            releaseThresholdMs: this.releaseThresholdMs,
        };
    }

    /**
     * 这个 key 的槽位现在怎么样。
     * 调用方据此区分用户的两种关窗:关掉正在监听的窗口 = 想停;关掉一张空白页 = 随手收拾。
     */
    inspect(key: string): SlotHealth {
        const slot = this.slots.get(key);
        if (!slot) {
            return 'none';
        }
        if (!slot.win.isClosed()) {
            return 'alive';
        }
        return slot.recycled ? 'closed-idle' : 'closed-active';
    }

    /** 借一扇窗。没有就建,空转的就唤回,窗口不够就按 Belady 置换掉最远才用得上的那个 */
    async acquire(req: LeaseRequest): Promise<Lease> {
        let slot = this.slots.get(req.key);

        // 用户可能随手关掉了我们的窗口。槽位就此作废,但**任务不受影响** ——
        // 这里直接丢掉它重建;要不要因此停掉监听,是调用方用 inspect() 自己决定的事。
        if (slot && slot.win.isClosed()) {
            this.slots.delete(req.key);
            logInfo(`旁路监听:监听窗口已不在(多半是被手动关掉了),这一轮重新开一扇。`);
            slot = undefined;
        }

        if (!slot) {
            await this.makeRoomFor(req.key);
            const win = await this.build(req);
            slot = {
                key: req.key,
                win,
                state: 'active',
                leases: 0,
                recycled: false,
                allowRecycle: req.allowRecycle,
                nextDueAt: req.nextDueAt ?? DUE_NOW,
                busy: req.busy ?? NOT_BUSY,
            };
            this.slots.set(req.key, slot);
        } else if (slot.state === 'idle') {
            slot.state = 'active';
        }

        // 「这一轮必须先导航」不记标志位,而是**看这扇窗现在停在哪** ——
        // 标志位会说谎(上一轮 goto 失败、页面自己跳走都能让它与实际脱节),而当前 URL 不会。
        // 空白页(刚从空转唤回、或导航失败留下的)就是「接不上上一轮」的确切形态。
        const mustNavigate = isBlank(slot.win);

        // 策略字段每轮刷新:任务的间隔、是否允许回收都可能被用户中途改掉
        slot.allowRecycle = req.allowRecycle;
        slot.nextDueAt = req.nextDueAt ?? DUE_NOW;
        slot.busy = req.busy ?? NOT_BUSY;
        slot.leases++;

        const target = slot;
        let released = false;
        return {
            window: target.win,
            mustNavigate,
            release: () => {
                if (released) {
                    return; // 幂等:重复还窗不能把计数扣成负数,那会让槽位永远显得「在用」
                }
                released = true;
                target.leases = Math.max(0, target.leases - 1);
            },
        };
    }

    /**
     * 一轮结束后的回收:按「闲置时长 vs 重建成本」把闲着的槽位降空转或释放,
     * 再按容量做 Belady 置换。**在租的、忙的、不允许回收的一律不动。**
     */
    async reclaim(now: number = Date.now()): Promise<void> {
        if (this.closing) {
            return; // 都要关光了,没有「回收」可言
        }
        for (const slot of [...this.slots.values()]) {
            if (!this.recyclable(slot)) {
                continue;
            }
            const gap = slot.nextDueAt() - now;
            if (gap >= this.releaseThresholdMs) {
                logInfo(
                    `旁路监听:窗口闲置 ${Math.round(gap / 1000)} 秒(超过释放阈值 ` +
                        `${Math.round(this.releaseThresholdMs / 1000)} 秒),先关掉,到点再重开。`
                );
                await this.drop(slot);
            } else if (slot.state === 'active' && gap >= this.idleThresholdMs) {
                await this.toIdle(slot);
            }
        }
        await this.enforceCapacity();
    }

    /**
     * 只关**某一个任务**的那扇窗,同池里别的任务一扇不碰。
     * 多任务下停单个任务走这里 —— 用 closeAll 会把同一台浏览器上还在跑的任务的窗一起关掉。
     * 幂等:槽位不存在(还没建、已被回收、用户自己关了)直接返回。
     */
    async closeSlot(key: string): Promise<void> {
        const slot = this.slots.get(key);
        if (slot) {
            await this.drop(slot);
        }
    }

    /** 收尾:关掉**我们自己开的**全部窗口。用户的窗口一扇都不碰 */
    async closeAll(): Promise<void> {
        this.closing = true;
        for (const slot of [...this.slots.values()]) {
            await this.drop(slot);
        }
    }

    /** 能不能动这个槽位:没人在租、不忙、且任务允许回收 */
    private recyclable(slot: Slot): boolean {
        if (slot.leases > 0) {
            return false;
        }
        if (!slot.allowRecycle) {
            return false;
        }
        // 下载还有字节没落完盘时把窗口 blank 掉,文件就残了 —— 而且残得悄无声息。
        try {
            return !slot.busy();
        } catch {
            return false; // 判断不了就当忙,宁可多占一扇窗
        }
    }

    /** 建一扇窗,并顺手把重建耗时实测出来(阈值全靠它,不能拍脑袋) */
    private async build(req: LeaseRequest): Promise<WatchWindow> {
        const t0 = Date.now();
        const open = this.opts.opener ?? ((h: WatchHost, u: string) => WatchWindow.open(h, u));
        const win = await open(this.host, req.url);
        this.armDialogGuard(win);
        // createTarget 立刻返回,页面未必加载完。`refresh: none` 的任务不会自己导航,
        // 不等这一下就会对着半成品页面采集。等不到也照常交出去(采集本身还有自己的等待)。
        await win.page.waitForLoadState?.('domcontentloaded', { timeout: HANDLE_LOAD_TIMEOUT_MS })
            .catch(() => undefined);
        if (req.onCreate) {
            await req.onCreate(win);
        }
        const cost = Date.now() - t0;
        if (cost > this.rebuildCostMs) {
            this.rebuildCostMs = cost;
            logInfo(
                `旁路监听:实测开窗耗时 ${cost} 毫秒,回收阈值随之调整为 ` +
                    `空转 ${Math.round(this.idleThresholdMs / 1000)} 秒 / 释放 ` +
                    `${Math.round(this.releaseThresholdMs / 1000)} 秒。`
            );
        }
        return win;
    }

    /**
     * 弹窗守卫:监听窗口后面没有人坐着,任何弹窗都会把这一页卡到超时。
     *
     * `beforeunload` 必须 **accept**(= 离开本页)而不是 dismiss(= 留在本页)——
     * 回收时那一次 `goto about:blank` 会触发它,dismiss 等于自己把回收堵死;
     * 其余 alert/confirm/prompt 一律 dismiss,取「什么也没答应」这一侧。
     * 注意:一旦挂了 dialog 监听,Playwright 的自动消化就不生效了,所以这里必须把**每种**弹窗都收掉。
     */
    private armDialogGuard(win: WatchWindow): void {
        try {
            win.page.on('dialog', (d) => {
                const kind = d.type();
                void (kind === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => undefined);
                logInfo(`旁路监听:监听窗口弹出了 ${kind} 对话框,已自动处理(不打扰你)。`);
            });
        } catch {
            // 挂不上不致命:大不了退回 Playwright 的默认消化
        }
    }

    /** 活跃 → 空转:页面内存整个归还,回来只要一次 goto */
    private async toIdle(slot: Slot): Promise<void> {
        try {
            await slot.win.page.goto('about:blank', {
                waitUntil: 'domcontentloaded',
                timeout: BLANK_TIMEOUT_MS,
            });
            slot.state = 'idle';
            slot.recycled = true;
            logInfo('旁路监听:窗口暂时降为空转(已归还页面内存,下轮到点再载入)。');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // 收尾途中、或窗口已经被关掉:这次 goto 注定失败,是预期内的,静静释放即可。
            // 真机实测踩到过 —— 一轮刚采完就点停止,面板上凭空多一条「降空转失败」的红字,
            // 而那扇窗恰恰是正在被我们自己关掉的。
            if (this.closing || slot.win.isClosed()) {
                await this.drop(slot);
                return;
            }
            // blank 不掉的页面(卡在 unload)留着也没用,直接释放,下轮重开。
            logError(`旁路监听:窗口降空转失败,改为关掉它下轮重开:${msg}`);
            await this.drop(slot);
        }
    }

    /** 空转/活跃 → 释放:关窗并注销槽位 */
    private async drop(slot: Slot): Promise<void> {
        this.slots.delete(slot.key);
        await slot.win.close().catch(() => undefined);
    }

    /** 新建之前先腾地方(容量是**建之前**就要满足的,否则会先超再降) */
    private async makeRoomFor(key: string): Promise<void> {
        const cap = this.opts.capacity ?? DEFAULT_CAPACITY;
        while (this.slots.size >= cap) {
            if (!(await this.evictOne(key))) {
                return;
            }
        }
    }

    /** 建完之后再兜一次底(策略字段可能中途变了,比如用户把某任务改成不可回收) */
    private async enforceCapacity(): Promise<void> {
        const cap = this.opts.capacity ?? DEFAULT_CAPACITY;
        while (this.slots.size > cap) {
            if (!(await this.evictOne(null))) {
                return;
            }
        }
    }

    /**
     * Belady 置换:在可动的槽位里,挑**下次到点最远**的那个关掉。
     * 这里的「未来」是真的已知(每个任务的间隔固定),所以这是理论最优置换,不是 LRU 那种猜。
     *
     * @returns 有没有真的置换掉一个
     */
    private async evictOne(exceptKey: string | null): Promise<boolean> {
        let victim: Slot | null = null;
        for (const slot of this.slots.values()) {
            if (slot.key === exceptKey || !this.recyclable(slot)) {
                continue;
            }
            if (!victim || slot.nextDueAt() > victim.nextDueAt()) {
                victim = slot;
            }
        }
        if (!victim) {
            // 全都动不了(在用/忙/不可回收)。这时**宁可超出上限**也不能硬关一个不可重建的窗口 ——
            // 那一关就是静默丢数据,而多占一扇窗只是多花点内存。
            if (!this.overCapacityWarned) {
                this.overCapacityWarned = true;
                logError(
                    '旁路监听:窗口数已达上限,但没有可回收的窗口(都在用、或标了不可回收),' +
                        '本次允许超出上限。要减少占用,请调长间隔或把可重建的任务标为允许回收。'
                );
            }
            return false;
        }
        logInfo(
            `旁路监听:窗口数已达上限,关掉下次到点最远的那扇(还有 ` +
                `${Math.round(Math.max(0, victim.nextDueAt() - Date.now()) / 1000)} 秒才轮到它)。`
        );
        await this.drop(victim);
        return true;
    }
}
