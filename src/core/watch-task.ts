// 旁路监听 · 任务层:一个被监听目标的全部「脑子」—— 采什么、和上一轮比、变了怎么说、记到哪。
//
// 它**不持有窗口**:`runOnce(page)` 每轮由调用方把一扇可用的窗口递进来。
// 这不是为了好看 —— 第 4 步的窗口池要在任务活着的时候把窗口收走再重建,
// 只要窗口还是任务的私有字段,那件事就无从谈起。任务只保管**跨轮次必须记住的东西**:
// 上一轮的行、指纹、告警是否已发、计数器、落盘句柄。
import type { Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import type { ExtractConfig, ExtractRow } from './macro-types';
import { extract } from './extractor';
import { diffRows, describeDiff, type RowDiff } from './row-diff';
import { logInfo, logError } from './logger';

/** 每轮采集前如何刷新页面 */
export type WatchRefreshMode =
    /** 重新导航到目标 URL(缺省)。适合「刷新才有新数据」的传统页面 */
    | 'reload'
    /** 不刷新,只重新读 DOM。适合自己会推送更新的 SPA,也更省资源、更不易触发风控 */
    | 'none';

/** 监听状态,供 UI 显示 */
export interface WatchStatus {
    running: boolean;
    /** 已完成的轮次 */
    rounds: number;
    /** 检测到变化的次数 */
    changes: number;
    /** 连续出错次数(成功一次即清零) */
    consecutiveErrors: number;
    /** 最近一次错误信息 */
    lastError: string | null;
    /** 最近一轮的行数 */
    lastRowCount: number;
    /** 连续「什么也没采到」的轮次(采到东西即清零) */
    consecutiveEmpty: number;
}

export interface WatchTaskOptions {
    /** 被监听页的地址 */
    url: string;
    /** 提取规则,与宏里用的是同一套(直接复用 extractor,不另造一套采集逻辑) */
    extract: ExtractConfig;
    /**
     * 行键字段名(可选):用哪个字段认「这是同一行」,从而识别出「同一行的值变了」。
     * 该填**稳定标识**(订单号、详情链接);留空则退化成整行内容哈希 —— 只认得出增删。
     * 填成每轮都变的字段(如「更新时间」)会让每行的键每轮都不同,diff 反而全是增删,详见 row-diff.ts。
     */
    rowKey?: string;
    /** 每轮采集前的刷新方式 */
    refresh?: WatchRefreshMode;
    /**
     * 两轮之间**允不允许把窗口收走**(降空转 / 关掉,到点再重建)。
     *
     * 不填时按 refresh 推:`reload` 的任务本来每轮就要重新导航,回收零损失 → 自动 true;
     * `none` 的任务缺省 false —— 判据不是「refresh 是什么」,而是**页面当前状态能不能只凭 URL 重建**,
     * 而这三类页面重建 = 静默丢数据:累积型(推送 append 的告警流/聊天工单)、
     * 瞬时事件(几秒即消失的弹窗气泡)、状态不在 URL 里(筛选条件/tab/滚动懒加载)。
     * 程序判断不了业务语义,所以缺省取不安全的那一侧,由知道答案的人手动打开。
     */
    allowRecycle?: boolean;
    /** 变化记录落盘路径(JSONL)。不传 = 只回调不落盘 */
    outFile?: string;
    /** 单轮采集的超时(毫秒),缺省 60 秒 */
    timeoutMs?: number;
    /**
     * 连续多少轮「什么也没采到」就升级为告警,缺省 3。
     * 不在第一轮就报是因为 0 行**可能是合法的**(列表真的空了、还没到货);
     * 但连着好几轮都空,就不该再和正常轮次长得一模一样。设为 0 或负数 = 不报。
     */
    emptyAlertRounds?: number;
    /** 每轮采集完都回调(无论有没有变化)。empty = 这一轮什么也没采到(0 行,或采到行但字段全空) */
    onSnapshot?: (info: { at: string; rows: ExtractRow[]; changed: boolean; empty: boolean }) => void;
    /** 仅在数据发生变化时回调。`diff` 给出「哪行哪个字段从什么变成什么」,首轮基线时为 null */
    onChange?: (info: {
        at: string;
        rows: ExtractRow[];
        previous: ExtractRow[] | null;
        diff: RowDiff | null;
    }) => void;
    /** 单轮出错回调。监听是长跑任务,**单轮失败不终止**,只报告 */
    onError?: (message: string) => void;
}

/** 单轮采集的缺省超时 */
const DEFAULT_ROUND_TIMEOUT_MS = 60000;
/** 连续多少轮空采集才升级为告警(缺省) */
const DEFAULT_EMPTY_ALERT_ROUNDS = 3;

/**
 * 把行数据压成一个可比对的稳定串。
 * 用 JSON 而非逐字段拼接:字段值里可能含分隔符,拼接会把「a|b」与「a」「b」混为一谈。
 * 不做哈希 —— 行数通常是几十到几千,直接比串既精确又省得处理哈希碰撞。
 */
function fingerprint(rows: ExtractRow[]): string {
    return JSON.stringify(rows);
}

/** 一个监听任务:跨轮次的记忆 + 一轮该做的事 */
export class WatchTask {
    private readonly opts: WatchTaskOptions;
    /** 是否已就「疑似登录失效」提醒过(避免每轮重复刷) */
    private loginWarned = false;
    /** 是否已就「连续空采集」提醒过(避免每轮重复刷,采到东西后复位) */
    private emptyWarned = false;
    private lastPrint: ExtractRow[] | null = null;
    private lastFp: string | null = null;
    private outReady = false;
    private outBroken = false;

    readonly status: WatchStatus = {
        running: false,
        rounds: 0,
        changes: 0,
        consecutiveErrors: 0,
        lastError: null,
        lastRowCount: 0,
        consecutiveEmpty: 0,
    };

    constructor(opts: WatchTaskOptions) {
        this.opts = opts;
    }

    /** 被监听页的地址(调用方开窗时要用) */
    get url(): string {
        return this.opts.url;
    }

    /** 这个任务的窗口能不能被窗口池回收(见 WatchTaskOptions.allowRecycle) */
    get allowRecycle(): boolean {
        return this.opts.allowRecycle ?? (this.opts.refresh ?? 'reload') === 'reload';
    }

    /**
     * 跑一轮:刷新 → 提取 → 比对 → 回调/落盘。
     * **任何异常都不终止监听**,只记录 —— 故本方法不抛,调用方照常排下一轮。
     *
     * @param page 这一轮借到的窗口。任务不持有窗口,每轮由调用方递进来。
     * @param opts.mustNavigate 这扇窗的内容接不上上一轮(新建的,或刚从 about:blank 唤回)。
     *   为真时**即使 `refresh: none` 也必须导航** —— 否则就是对着一张空白页采集,
     *   得到 0 行,而 0 行和「数据真的空了」在指纹上一模一样,错得悄无声息。
     */
    async runOnce(page: Page, opts: { mustNavigate?: boolean } = {}): Promise<void> {
        const at = new Date().toISOString();
        try {
            const timeout =
                this.opts.timeoutMs && this.opts.timeoutMs > 0 ? this.opts.timeoutMs : DEFAULT_ROUND_TIMEOUT_MS;
            if ((this.opts.refresh ?? 'reload') === 'reload' || opts.mustNavigate) {
                await page.goto(this.opts.url, { waitUntil: 'domcontentloaded', timeout });
            }
            const rows = await extract(page, this.opts.extract);
            this.checkLoginState(page, rows);
            const empty = this.checkEmptyHarvest(rows);
            const fp = fingerprint(rows);
            const changed = this.lastFp !== null && fp !== this.lastFp;
            const isFirst = this.lastFp === null;

            this.status.rounds++;
            this.status.lastRowCount = rows.length;
            this.status.consecutiveErrors = 0;
            this.status.lastError = null;

            if (changed) {
                this.status.changes++;
                // 整体指纹只说明「变了」;行级 diff 才说得出变在哪 —— 也是「整批丢失」与
                // 「真有变化」的唯一区分手段(两者在指纹上完全一样)。见 row-diff.ts 开头。
                const diff = diffRows(this.lastPrint ?? [], rows, this.opts.rowKey);
                logInfo(`旁路监听:第 ${this.status.rounds} 轮检测到数据变化 —— ${describeDiff(diff)}`);
                if (diff.massRemoval) {
                    logError(
                        `旁路监听:第 ${this.status.rounds} 轮疑似批量丢失(${this.lastPrint?.length ?? 0} 行 → ${rows.length} 行,无新增无改值),` +
                            '请确认页面是否正常加载、登录态是否仍有效。'
                    );
                }
                // rows 全量快照保留(旧记录格式不变、老工具照常能读),diff 是**新增**字段。
                this.appendOut({
                    at,
                    kind: 'change',
                    rows,
                    previousRowCount: this.lastPrint?.length ?? 0,
                    diff,
                });
                this.opts.onChange?.({ at, rows, previous: this.lastPrint, diff });
            } else if (isFirst) {
                logInfo(`旁路监听:已取得基线数据(${rows.length} 行)。`);
                this.appendOut({ at, kind: 'baseline', rows });
            }

            this.lastFp = fp;
            this.lastPrint = rows;
            this.opts.onSnapshot?.({ at, rows, changed, empty });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.status.consecutiveErrors++;
            this.status.lastError = msg;
            // 监听是长跑任务:网络抖动、页面偶发慢都可能让单轮失败。
            // 单轮失败即终止会让「跑一整天」变成不可能,故只报告、继续下一轮。
            logError(`旁路监听:第 ${this.status.rounds + 1} 轮采集失败(将继续下一轮):${msg}`);
            this.opts.onError?.(msg);
        }
    }

    /**
     * 登录态失效的识别与提醒。
     *
     * 监听是长跑任务,跑着跑着 cookie 过期是常态。此时页面通常会被**跳走**到登录页,
     * 于是采到的是登录页的空结果 —— 而空结果与「数据真的为空」在指纹上没有区别,
     * 不提醒的话,用户会对着一屏「无变化」以为一切正常,其实早就断了。
     *
     * 判据只用「最终 URL 的路径被跳走」这一条硬信号,不猜关键词:
     * 各家登录页地址千奇百怪,靠 /login 之类的词库既漏又误。跳走本身已经足够说明问题。
     * 提醒只发一次(fixed 后自动复位),避免每轮刷屏;监听**不停**——
     * 用户完全可能在自己的浏览器里重新登录,那之后下一轮就会自己恢复。
     */
    private checkLoginState(page: Page, rows: ExtractRow[]): void {
        let redirected = false;
        let now = '';
        try {
            now = page.url();
            const a = new URL(now);
            const b = new URL(this.opts.url);
            redirected = a.origin !== b.origin || a.pathname !== b.pathname;
        } catch {
            return; // URL 解析不了就不判,宁可不提醒也不误报
        }
        // 「被跳走」单独一条还不够:有站点本来就会正常跳转(/ → /home、补语言前缀等),
        // 只凭跳转就报会天天误报。加上「这一轮采到的全是空值」才有把握 ——
        // 登录页上任何业务选择器都取不到东西,而正常跳转后的页面照样有数据。
        // (注意不能用「行数为 0」:single 模式即使在登录页也会返回一行空值。)
        if (redirected && isAllEmpty(rows)) {
            if (!this.loginWarned) {
                this.loginWarned = true;
                const msg =
                    '页面被跳转到了 ' + now + ' 且没采到数据,通常是登录态失效了。' +
                    '请在你自己的浏览器里重新登录,监听会自动恢复(不用重开)。';
                logError('旁路监听:' + msg);
                this.opts.onError?.(msg);
            }
            return;
        }
        if (this.loginWarned && (!redirected || !isAllEmpty(rows))) {
            this.loginWarned = false;
            logInfo('旁路监听:页面已回到目标地址,监听恢复正常。');
        }
    }

    /**
     * 空采集的识别与提醒 —— 治「静默失败」。
     *
     * 采不到东西时,面板上是「采集完成(0 行,无变化)」,与一切正常的轮次**一字不差**。
     * 于是监听可以整夜跑在一条早就失效的规则上,而用户以为「一直没变化」。
     * (实测踩过:采集规则还是别的站留下的模板,每轮 0 行,看起来一切安好。)
     *
     * 判「什么也没采到」用两条,任一成立即算空:
     *   · 一行都没有 —— list 类模式下最常见的「选择器没命中」。
     *   · 采到了行,但**每一行的每个字段都是空的** —— 容器命中了、字段选择器没命中,
     *     以及 single 模式的典型形态(它无论如何都会返回一行,只看行数永远发现不了问题)。
     *
     * 不在第一轮就报:0 行**可能是合法的**(列表真的空了)。连续 `emptyAlertRounds` 轮(缺省 3)
     * 才升级为告警,且只报一次 —— 采到东西后自动复位,下次再空还会再报。
     * 登录失效已由 checkLoginState 归因得更具体,那条报过了这里就不再重复刷。
     *
     * @returns 这一轮是不是「什么也没采到」
     */
    private checkEmptyHarvest(rows: ExtractRow[]): boolean {
        if (!isAllEmpty(rows)) {
            if (this.emptyWarned) {
                this.emptyWarned = false;
                logInfo('旁路监听:又采到数据了,空采集告警解除。');
            }
            this.status.consecutiveEmpty = 0;
            return false;
        }
        this.status.consecutiveEmpty++;
        const threshold = this.opts.emptyAlertRounds ?? DEFAULT_EMPTY_ALERT_ROUNDS;
        // loginWarned 时不重复报:那条已经说清了「是登录态失效」,比这条泛泛的更有用。
        if (threshold > 0 && !this.emptyWarned && !this.loginWarned && this.status.consecutiveEmpty >= threshold) {
            this.emptyWarned = true;
            const msg =
                `已连续 ${this.status.consecutiveEmpty} 轮什么也没采到` +
                (rows.length === 0 ? '(0 行)' : `(${rows.length} 行,但字段全是空的)`) +
                '。若目标页确有数据,多半是采集规则没命中当前页面 —— ' +
                '请核对选择器是不是别的站留下的、页面是否需要更长加载时间。';
            logError('旁路监听:' + msg);
            this.opts.onError?.(msg);
        }
        return true;
    }

    /** 变化记录 JSONL 追加写:懒建目录,出错即熔断(监听本身不能因为写不了盘而中断) */
    private appendOut(entry: Record<string, unknown>): void {
        const file = this.opts.outFile;
        if (!file || this.outBroken) {
            return;
        }
        try {
            if (!this.outReady) {
                fs.mkdirSync(path.dirname(file), { recursive: true });
                this.outReady = true;
            }
            fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf-8');
        } catch (err) {
            this.outBroken = true;
            const msg = err instanceof Error ? err.message : String(err);
            logError(`旁路监听:变化记录落盘失败,已停止记录(不影响监听本身):${msg}`);
        }
    }
}

/**
 * 「这一轮什么也没采到」:0 行,或采到行但每一行的每个字段都是空的。
 * 登录失效判定与空采集告警共用同一条判据 —— 它们判的本来就是同一件事,
 * 只是归因不同(被跳走 = 登录失效;没跳走 = 规则没命中)。
 */
function isAllEmpty(rows: ExtractRow[]): boolean {
    return (
        rows.length === 0 ||
        rows.every((r) => Object.values(r).every((v) => String(v ?? '').trim() === ''))
    );
}
