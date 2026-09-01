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
import { diffRows, describeDiff, type RowDiff } from './row-diff';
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
    /**
     * 行键字段名(可选):用哪个字段认「这是同一行」,从而识别出「同一行的值变了」。
     * 该填**稳定标识**(订单号、详情链接);留空则退化成整行内容哈希 —— 只认得出增删。
     * 填成每轮都变的字段(如「更新时间」)会让每行的键每轮都不同,diff 反而全是增删,详见 row-diff.ts。
     */
    rowKey?: string;
    /** 轮询间隔(毫秒)。低于 1000 会被抬到 1000——盯得太紧既无意义又像攻击 */
    intervalMs: number;
    /** 每轮采集前的刷新方式 */
    refresh?: WatchRefreshMode;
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
    /**
     * 下载捕获(可选)。不配 = 完全不碰下载。
     *
     * 监听窗口触发的下载,字节由我们在响应阶段自己接走存到 `dir`,并且**不会落进用户的下载目录**。
     * 之所以不用 Playwright 那套下载 API:`connectOverCDP` 的下载行为是**浏览器级**的,
     * 一改就把用户自己的下载也改了(实测 `Browser.setDownloadBehavior` 带 sessionId 也拦不住,
     * 见 verify-download-scope-precise)。这里走 per-target 的 Fetch 拦截,才真正只圈住自己。
     */
    download?: {
        /**
         * 要接管的下载地址通配(CDP urlPattern 语法,`*` 匹配任意)。**必填,且不接受 `*`**。
         *
         * 这不是保守起见:命中的每一条请求都会被 `failRequest(Aborted)` 掐掉(那是不留痕的唯一办法),
         * 写成 `*` 就会把监听页自己的 HTML、脚本、接口响应全部掐掉 —— 页面直接白屏,监听也就没了。
         * 所以这里必须填只圈得住下载地址的模式,例如 `*export*`。
         */
        urlPattern: string;
        /** 字节存到哪个目录(懒建) */
        dir: string;
    };
    /** 单轮出错回调。监听是长跑任务,**单轮失败不终止**,只报告 */
    onError?: (message: string) => void;
    /** 捕获到一个下载文件时回调 */
    onDownload?: (info: { at: string; url: string; file: string; bytes: number }) => void;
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
    /** 连续「什么也没采到」的轮次(采到东西即清零) */
    consecutiveEmpty: number;
}

/** `Fetch.requestPaused` 事件里我们用得上的那几个字段 */
interface FetchPausedEvent {
    requestId: string;
    request?: { url?: string };
    responseHeaders?: Array<{ name: string; value: string }>;
}

/**
 * 决定捕获到的下载存成什么文件名:优先 `Content-Disposition` 里的 filename,
 * 其次 URL 末段,都没有就用时间戳兜底。
 * 一律消毒成纯文件名 —— 服务端给的名字是不可信输入,`../` 能把文件写到目录外面去。
 */
function pickDownloadName(e: FetchPausedEvent): string {
    const headers = e.responseHeaders || [];
    const cd = headers.find((h) => h.name.toLowerCase() === 'content-disposition')?.value || '';
    // RFC 5987 的 filename*=UTF-8''xxx 优先(中文名常走这个),其次普通 filename=
    const star = /filename\*\s*=\s*[^']*''([^;]+)/i.exec(cd);
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd);
    let name = '';
    if (star) {
        try {
            name = decodeURIComponent(star[1].trim());
        } catch {
            name = star[1].trim();
        }
    } else if (plain) {
        name = plain[1].trim();
    }
    if (!name) {
        try {
            name = decodeURIComponent(new URL(e.request?.url || '').pathname.split('/').pop() || '');
        } catch {
            name = '';
        }
    }
    // 先把分隔符换掉再取 basename,`..` 这类相对路径片段就无处落脚;
    // 再清掉 Windows 文件名非法字符与控制字符(连字符、空格是合法的,别顺手删掉)。
    name = path
        .basename(name.replace(/[\\/]/g, '_'))
        .replace(/[<>:"|?*]/g, '_')
        // 控制字符逐字过滤而不用正则:把控制字符写进正则字面量既难读、又极易被工具链改坏
        .split('')
        .map((ch) => ((ch.codePointAt(0) ?? 0) < 0x20 ? '_' : ch))
        .join('')
        .trim();
    return name || `download-${Date.now()}.bin`;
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
    /** 是否已就「疑似登录失效」提醒过(避免每轮重复刷) */
    private loginWarned = false;
    /** 是否已就「连续空采集」提醒过(避免每轮重复刷,采到东西后复位) */
    private emptyWarned = false;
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
        consecutiveEmpty: 0,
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
        // 下载捕获是可选项:没配 download 时这里直接返回,连 Fetch 域都不开。
        await this.enableDownloadCapture();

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
            this.checkLoginState(rows);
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
        this.schedule();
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
    private checkLoginState(rows: ExtractRow[]): void {
        if (!this.page) {
            return;
        }
        let redirected = false;
        let now = '';
        try {
            now = this.page.url();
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
        const allEmpty =
            rows.length === 0 ||
            rows.every((r) => Object.values(r).every((v) => String(v ?? '').trim() === ''));
        if (redirected && allEmpty) {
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
        if (this.loginWarned && (!redirected || !allEmpty)) {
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
        const empty =
            rows.length === 0 ||
            rows.every((r) => Object.values(r).every((v) => String(v ?? '').trim() === ''));
        if (!empty) {
            if (this.emptyWarned) {
                this.emptyWarned = false;
                logInfo('旁路监听:又采到数据了,空采集告警解除。');
            }
            this.status.consecutiveEmpty = 0;
            return false;
        }
        this.status.consecutiveEmpty++;
        const threshold = this.opts.emptyAlertRounds ?? 3;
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

    /**
     * 开启下载捕获(仅当配置了 `download`)。
     *
     * 只挂在**我们自己那个 target 的 session** 上,所以用户在别的标签页下载什么都不经过这里。
     * 收尾动作固定为 `failRequest(Aborted)`,这是三选一实测出来的唯一正解
     * (scripts/verify-download-no-trace):`continueResponse` 会让文件照样落进**用户的下载目录**,
     * `fulfillRequest(204)` 更糟——留下一个 `.crdownload` 残骸。用户看见自己没下过的文件就是留痕。
     */
    private async enableDownloadCapture(): Promise<void> {
        const dl = this.opts.download;
        const sess = this.pageSession;
        if (!dl || !sess) {
            return;
        }
        // 空模式或 `*` 会把监听页自己的全部响应一并掐掉,等于自杀。宁可不开,也不能开成这样。
        const pattern = (dl.urlPattern || '').trim();
        if (!pattern || pattern === '*') {
            logError('旁路监听:下载捕获需要一个具体的地址通配(不能为空、也不能是 *),已跳过下载捕获。');
            return;
        }
        sess.on('Fetch.requestPaused', (e) => {
            void this.onDownloadPaused(sess, dl.dir, e as FetchPausedEvent);
        });
        await sess.send('Fetch.enable', {
            patterns: [{ urlPattern: pattern, requestStage: 'Response' }],
        });
        logInfo(`旁路监听:已开启下载捕获,文件将存到 ${dl.dir}(不经过你的下载目录)。`);
    }

    /** 响应阶段拿到字节 → 落盘 → 掐掉这条下载,使浏览器不再把它当下载处理 */
    private async onDownloadPaused(sess: CDPSession, dir: string, e: FetchPausedEvent): Promise<void> {
        const requestId = e.requestId;
        const url = e.request?.url || '';
        try {
            const body = (await sess.send('Fetch.getResponseBody', { requestId })) as {
                body: string;
                base64Encoded: boolean;
            };
            const buf = Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf-8');
            const file = this.uniqueDownloadPath(dir, pickDownloadName(e));
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(file, buf);
            logInfo(`旁路监听:已捕获下载 ${path.basename(file)}(${buf.length} 字节)。`);
            this.opts.onDownload?.({ at: new Date().toISOString(), url, file, bytes: buf.length });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logError(`旁路监听:捕获下载失败(${url}):${msg}`);
        } finally {
            // 无论成败都要给这条请求一个结局,否则它会一直悬着、页面转圈转到超时。
            await sess.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => undefined);
        }
    }

    /** 同名文件不覆盖:加 -1、-2 …(监听是长跑任务,同一个导出名会反复出现) */
    private uniqueDownloadPath(dir: string, name: string): string {
        const ext = path.extname(name);
        const base = path.basename(name, ext);
        let candidate = path.join(dir, name);
        for (let i = 1; fs.existsSync(candidate); i++) {
            candidate = path.join(dir, `${base}-${i}${ext}`);
        }
        return candidate;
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
