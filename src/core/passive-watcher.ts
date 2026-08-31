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
//    连带把**用户自己的下载**劫持到我们指定的目录 —— 那是比抢焦点更严重的干扰。
// ② 但 `noDefaults` 是 **browser 级**的,它把焦点模拟对所有 target 一并关掉,于是我们那个后台窗口
//    会被 Chrome 当后台页降级:定时器降到 1 次/秒、requestAnimationFrame 直接停摆(实测 5/50 次、rAF 0 次)。
//    解法是 `Emulation.setFocusEmulationEnabled` 恰好是 **target 级**的 ——
//    只对我们自己的窗口开,工具窗口恢复满速(50/50、rAF 301),用户页纹丝不动(仍 5/50、rAF 0)。
//    实测见 scripts/verify-watcher-focus-scope.mjs。
// ③ 收尾只关**我们自己开的那个 target**,并且**永不调用 provider 的 stop()** ——
//    浏览器是用户的,关掉它是越界。配套的 `adspower-attach` provider 的 stop() 本身也是空操作。
import type { Page, BrowserContext, Browser, CDPSession } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import type { ExtractConfig, ExternalBrowserConfig, ExtractRow } from './macro-types';
import { extract } from './extractor';
import { startExternalBrowser } from './browser-providers';
import { logInfo, logError } from './logger';

/** 每轮采集前如何刷新页面 */
export type WatchRefreshMode =
    /** 重新导航到目标 URL(缺省)。适合「刷新才有新数据」的传统页面 */
    | 'reload'
    /** 不刷新,只重新读 DOM。适合自己会推送更新的 SPA,也更省资源、更不易触发风控 */
    | 'none';

export interface WatchOptions {
    /** 怎么拿到浏览器。旁路监听应当用 `adspower-attach` 这类**接管型** provider */
    external: ExternalBrowserConfig;
    /** 被监听页的地址 */
    url: string;
    /** 提取规则,与宏里用的是同一套(直接复用 extractor,不另造一套采集逻辑) */
    extract: ExtractConfig;
    /** 轮询间隔(毫秒)。低于 1000 会被抬到 1000——盯得太紧既无意义又像攻击 */
    intervalMs: number;
    /** 每轮采集前的刷新方式 */
    refresh?: WatchRefreshMode;
    /** 变化记录落盘路径(JSONL)。不传 = 只回调不落盘 */
    outFile?: string;
    /** 单轮采集的超时(毫秒),缺省 60 秒 */
    timeoutMs?: number;
    /** 每轮采集完都回调(无论有没有变化) */
    onSnapshot?: (info: { at: string; rows: ExtractRow[]; changed: boolean }) => void;
    /** 仅在数据发生变化时回调 */
    onChange?: (info: { at: string; rows: ExtractRow[]; previous: ExtractRow[] | null }) => void;
    /** 单轮出错回调。监听是长跑任务,**单轮失败不终止**,只报告 */
    onError?: (message: string) => void;
}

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
}

/**
 * 把行数据压成一个可比对的稳定串。
 * 用 JSON 而非逐字段拼接:字段值里可能含分隔符,拼接会把「a|b」与「a」「b」混为一谈。
 * 不做哈希 —— 行数通常是几十到几千,直接比串既精确又省得处理哈希碰撞。
 */
function fingerprint(rows: ExtractRow[]): string {
    return JSON.stringify(rows);
}

export class PassiveWatcher {
    private readonly opts: WatchOptions;
    private browser: Browser | null = null;
    private context: BrowserContext | null = null;
    private page: Page | null = null;
    /** 我们自己开的那个 target 的 id —— 收尾时只关它 */
    private targetId: string | null = null;
    private pageSession: CDPSession | null = null;
    private stopFn: (() => Promise<void>) | null = null;
    private timer: NodeJS.Timeout | null = null;
    private stopped = false;
    private lastPrint: ExtractRow[] | null = null;
    private lastFp: string | null = null;
    private outReady = false;
    private outBroken = false;

    private status: WatchStatus = {
        running: false,
        rounds: 0,
        changes: 0,
        consecutiveErrors: 0,
        lastError: null,
        lastRowCount: 0,
    };

    constructor(opts: WatchOptions) {
        this.opts = opts;
    }

    getStatus(): WatchStatus {
        return { ...this.status };
    }

    /** 连接浏览器、开出自己的窗口并开始轮询。失败抛中文可读 Error */
    async start(): Promise<void> {
        if (this.status.running) {
            throw new Error('监听已经在运行中。');
        }
        const { chromium } = await import('playwright');

        const launched = await startExternalBrowser(this.opts.external);
        this.stopFn = launched.stop;

        // ① noDefaults:见文件头。这是「不干扰用户」的前提,不是可调项。
        this.browser = await chromium.connectOverCDP(launched.wsEndpoint, { noDefaults: true });
        // 用户随时可能把整个浏览器/环境关掉。不管的话,之后每一轮都会抛同一个连接错误,
        // 一路刷到他自己发现并点停止;这里一次性收尾并说明原因。
        // (我们自己 stop() 时也会触发这个事件,靠 stopped 标志区分,避免重入。)
        this.browser.on('disconnected', () => {
            if (this.stopped) {
                return;
            }
            logInfo('旁路监听:与浏览器的连接已断开(通常是环境被关掉了),监听结束。');
            this.opts.onError?.('与浏览器的连接已断开(通常是你关掉了这个浏览器或 AdsPower 环境),监听已结束。');
            void this.stop();
        });

        const contexts = this.browser.contexts();
        if (contexts.length === 0) {
            throw new Error('已连上浏览器,但它没有可用的浏览上下文,无法开启监听窗口。');
        }
        // 用**默认 context**,因为用户的登录态在里面。
        // (独立 context 的下载确实更好隔离,但那里是全新的、没登录 —— 监听场景用不了。)
        this.context = contexts[0];

        await this.openOwnWindow();
        // 顺序有讲究:先最小化(它会让窗口进入「不可见」从而被降频),再开焦点模拟把降频顶回去。
        await this.minimizeOwnWindow();
        await this.enableFocusForOwnWindow();

        this.status.running = true;
        this.stopped = false;
        logInfo(`旁路监听:已就绪,目标 ${this.opts.url},间隔 ${this.effectiveInterval()} 毫秒。`);

        // 立刻跑一轮拿基线,而不是干等一个间隔
        void this.tick();
    }

    /** 停止监听:只关我们自己开的窗口,用户的浏览器与页面原样保留 */
    async stop(): Promise<void> {
        this.stopped = true;
        this.status.running = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        // 只关自己那个 target。用 browser 级 CDP 会话发命令,因为此刻 page 可能已被用户手动关掉。
        // 浏览器已经断开时不必再试着关窗口:窗口随浏览器一起没了,
        // 硬试只会打一条「关闭失败,请手动关闭」的误导日志——那个窗口根本不存在了。
        if (this.targetId && this.browser && this.browser.isConnected()) {
            try {
                const s = await this.browser.newBrowserCDPSession();
                await s.send('Target.closeTarget', { targetId: this.targetId });
                await s.detach().catch(() => undefined);
                logInfo('旁路监听:已关闭监听窗口。');
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                logError(`旁路监听:关闭监听窗口失败(可手动关闭该窗口):${msg}`);
            }
        }
        // 只断开连接,**不关浏览器**。Playwright 的 browser.close() 对 connectOverCDP 得到的
        // 连接语义是「断开」,不会真去关别人的浏览器;这里仍显式包 catch,避免收尾异常盖过主流程。
        if (this.browser) {
            await this.browser.close().catch(() => undefined);
            this.browser = null;
        }
        // ⚠ 刻意**不调用** this.stopFn:那是「归还环境」的钩子,而这个浏览器根本不是我们启的。
        // 接管型 provider 的 stop() 本身也是空操作,这里连调都不调,是第二道保险。
        this.stopFn = null;
        this.context = null;
        this.page = null;
        this.pageSession = null;
        this.targetId = null;
    }

    private effectiveInterval(): number {
        return Math.max(1000, Math.floor(this.opts.intervalMs || 0) || 5000);
    }

    /**
     * 开一个属于我们自己的窗口。
     * 为什么不用 `context.newPage()`:那会在**用户当前的窗口**里插一个新标签页 —— 抢走他的视线,
     * 属于干扰型有感。CDP 的 `Target.createTarget` 才能指定 `newWindow`(独立窗口)与
     * `background`(不抢前台),这是 Playwright API 没有暴露的能力。
     */
    private async openOwnWindow(): Promise<void> {
        if (!this.browser || !this.context) {
            throw new Error('浏览器尚未连接。');
        }
        const before = new Set(this.context.pages());
        const bs = await this.browser.newBrowserCDPSession();
        const created = (await bs.send('Target.createTarget', {
            url: this.opts.url,
            newWindow: true,
            background: true,
        })) as { targetId: string };
        this.targetId = created.targetId;
        await bs.detach().catch(() => undefined);

        // 把 targetId 对应到 Playwright 的 Page 对象。
        // 不靠「URL 相同」或「新增的那个」来猜 —— 用户可能同时也在开页,而且目标站点会重定向,
        // URL 对不上。改为逐个建 CDPSession 反查 targetId,这是确定性匹配,无竞态。
        // (项目里 per-page CDP 会话去重用的也是这套 Target.getTargetInfo 反查。)
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
            for (const p of this.context.pages()) {
                if (before.has(p)) {
                    continue; // 连接前就存在的页,一律是用户的,不碰
                }
                try {
                    const s = await this.context.newCDPSession(p);
                    const info = (await s.send('Target.getTargetInfo')) as {
                        targetInfo?: { targetId?: string };
                    };
                    if (info.targetInfo?.targetId === this.targetId) {
                        this.page = p;
                        this.pageSession = s;
                        logInfo('旁路监听:已开出独立监听窗口(后台打开,不抢用户前台)。');
                        return;
                    }
                    await s.detach().catch(() => undefined);
                } catch {
                    // 该页可能刚被关掉或还没准备好,跳过继续找
                }
            }
            await new Promise((r) => setTimeout(r, 300));
        }
        throw new Error('已创建监听窗口,但未能在 15 秒内取得其页面句柄,监听无法启动。');
    }

    /**
     * 把我们自己的窗口最小化。
     *
     * 这一步是自检实测逼出来的,不是审美选择:`background: true` 只保证不抢**焦点**,
     * 新窗口仍然会**盖在用户的窗口上**。实测用户页的定时器因此从满速 30 次/3 秒掉到 3 次 ——
     * 浏览器判定用户那个窗口被遮挡、于是把它降频了。用户页跑慢了,这就是货真价实的干扰。
     * 最小化之后它不再遮挡任何东西;而我们自己被最小化带来的降频,由紧随其后的焦点模拟顶回去
     * (verify-watcher-focus-scope 正是在最小化状态下测出 50/50、rAF 301 的)。
     *
     * 副作用是好的:用户屏幕上不会凭空多出一个窗口,只在任务栏留个图标 ——
     * 「明示型有感」也压到了最低,而用户随时可以点开它看看在监听什么。
     */
    private async minimizeOwnWindow(): Promise<void> {
        if (!this.browser || !this.targetId) {
            return;
        }
        try {
            const bs = await this.browser.newBrowserCDPSession();
            const win = (await bs.send('Browser.getWindowForTarget', {
                targetId: this.targetId,
            })) as { windowId: number };
            await bs.send('Browser.setWindowBounds', {
                windowId: win.windowId,
                bounds: { windowState: 'minimized' },
            });
            await bs.detach().catch(() => undefined);
            logInfo('旁路监听:监听窗口已最小化(避免遮挡用户窗口导致其被浏览器降频)。');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // 不致命:监听照样能跑,只是那个窗口会摆在用户桌面上。报清楚,让用户知道可以自己最小化。
            logError(`旁路监听:最小化监听窗口失败,它可能挡住你的窗口(可手动最小化):${msg}`);
        }
    }

    /**
     * 只给**我们自己的窗口**打开焦点模拟。
     * 见文件头②:noDefaults 关掉了 browser 级焦点模拟,后台窗口会被 Chrome 降频到几乎不动;
     * 而这条命令是 target 级的,单独开只影响我们,用户的页不受任何影响(已实测)。
     * 失败不致命:降频只是让采集变慢/懒加载不触发,不影响正确性,故降级为警告继续跑。
     */
    private async enableFocusForOwnWindow(): Promise<void> {
        if (!this.pageSession) {
            return;
        }
        try {
            await this.pageSession.send('Emulation.setFocusEmulationEnabled', { enabled: true });
            logInfo('旁路监听:已为监听窗口单独启用焦点模拟(避免后台降频;不影响用户页面)。');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logError(
                `旁路监听:为监听窗口启用焦点模拟失败,该窗口可能被浏览器降频、采集变慢:${msg}`
            );
        }
    }

    /** 排下一轮。用 setTimeout 链而非 setInterval:避免上一轮没跑完就叠下一轮 */
    private schedule(): void {
        if (this.stopped) {
            return;
        }
        this.timer = setTimeout(() => void this.tick(), this.effectiveInterval());
    }

    /** 跑一轮:刷新 → 提取 → 比对 → 回调/落盘。**任何异常都不终止监听**,只记录 */
    private async tick(): Promise<void> {
        if (this.stopped || !this.page) {
            return;
        }
        const at = new Date().toISOString();
        try {
            if (this.page.isClosed()) {
                // 用户手动关掉了我们的窗口 —— 视为「他不想再监听了」,安静收尾,不自作主张重开。
                logInfo('旁路监听:监听窗口已被关闭,停止监听。');
                await this.stop();
                return;
            }
            const timeout = this.opts.timeoutMs && this.opts.timeoutMs > 0 ? this.opts.timeoutMs : 60000;
            if ((this.opts.refresh ?? 'reload') === 'reload') {
                await this.page.goto(this.opts.url, { waitUntil: 'domcontentloaded', timeout });
            }
            const rows = await extract(this.page, this.opts.extract);
            const fp = fingerprint(rows);
            const changed = this.lastFp !== null && fp !== this.lastFp;
            const isFirst = this.lastFp === null;

            this.status.rounds++;
            this.status.lastRowCount = rows.length;
            this.status.consecutiveErrors = 0;
            this.status.lastError = null;

            if (changed) {
                this.status.changes++;
                logInfo(`旁路监听:第 ${this.status.rounds} 轮检测到数据变化(${rows.length} 行)。`);
                this.appendOut({ at, kind: 'change', rows, previousRowCount: this.lastPrint?.length ?? 0 });
                this.opts.onChange?.({ at, rows, previous: this.lastPrint });
            } else if (isFirst) {
                logInfo(`旁路监听:已取得基线数据(${rows.length} 行)。`);
                this.appendOut({ at, kind: 'baseline', rows });
            }

            this.lastFp = fp;
            this.lastPrint = rows;
            this.opts.onSnapshot?.({ at, rows, changed });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.status.consecutiveErrors++;
            this.status.lastError = msg;
            // 监听是长跑任务:网络抖动、页面偶发慢都可能让单轮失败。
            // 单轮失败即终止会让「跑一整天」变成不可能,故只报告、继续下一轮。
            logError(`旁路监听:第 ${this.status.rounds + 1} 轮采集失败(将继续下一轮):${msg}`);
            this.opts.onError?.(msg);
        }
        this.schedule();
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
