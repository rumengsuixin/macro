// 旁路监听 · 连接层:把「拿到用户那台浏览器」这件事单独关起来。
//
// 它只负责四件事:让 provider 交出 CDP 端点、连上去、找到用户登录态所在的默认 context、
// 在对方断开时喊一声。**它不知道有多少个监听任务、也不知道监听是什么** ——
// 这正是它值得独立存在的原因:一台浏览器只该被连一次,而任务可以有很多个。
// (多任务共用一个 host 的引用计数在第 5 步落地;现在只有一个任务,没有可计的东西,
//  故此处保持「一个 host 一条连接」的最简形态,不预埋用不上的计数器。)
//
// ⚠ 两条不可退让的底线在这里(改动前先读 passive-watcher.ts 开头的实测结论):
//   ① `noDefaults: true` —— 否则 Playwright 会把**用户自己的下载**劫持到我们的目录。
//   ② 收尾只 `disconnect`,**永不调用 provider 的 stop()** —— 浏览器是用户的,关它就是越界。
import type { Browser, BrowserContext, CDPSession } from 'playwright';
import type { ExternalBrowserConfig } from './macro-types';
import { startExternalBrowser } from './browser-providers';
import { logInfo } from './logger';

export interface WatchHostOptions {
    /** 怎么拿到浏览器。旁路监听应当用 `adspower-attach` 这类**接管型** provider */
    external: ExternalBrowserConfig;
    /**
     * 连接意外断开时回调(用户关掉了浏览器/环境)。
     * 我们自己 close() 触发的断开**不会**走这里 —— 靠 closing 标志区分,避免收尾重入。
     */
    onDisconnected?: () => void;
}

/** 一条到「用户那台浏览器」的连接。一台浏览器一个,不与任务一一对应。 */
export class WatchHost {
    private readonly opts: WatchHostOptions;
    private browserRef: Browser | null = null;
    private contextRef: BrowserContext | null = null;
    /**
     * provider 的「归还环境」钩子。**只存不调**:接管场景下浏览器不是我们启的。
     * 存着是为了让形态与其他 provider 使用点一致,也让「为什么不调」这件事有处可写。
     */
    private stopFn: (() => Promise<void>) | null = null;
    private closing = false;

    constructor(opts: WatchHostOptions) {
        this.opts = opts;
    }

    /** 已连接的浏览器。未连接时抛 —— 调用方拿到 null 也没有别的办法可想 */
    get browser(): Browser {
        if (!this.browserRef) {
            throw new Error('浏览器尚未连接。');
        }
        return this.browserRef;
    }

    /** 用户登录态所在的那个 context */
    get context(): BrowserContext {
        if (!this.contextRef) {
            throw new Error('浏览器尚未连接。');
        }
        return this.contextRef;
    }

    /** 连接是否还活着。收尾时据此决定还要不要发 CDP 命令 */
    isAlive(): boolean {
        return !!this.browserRef && this.browserRef.isConnected();
    }

    /** 开一条 browser 级 CDP 会话(开窗/关窗/取窗口边界都要它) */
    async newBrowserSession(): Promise<CDPSession> {
        return this.browser.newBrowserCDPSession();
    }

    /** 启动 provider、连上浏览器、锁定默认 context。失败抛中文可读 Error */
    async connect(): Promise<void> {
        const { chromium } = await import('playwright');

        const launched = await startExternalBrowser(this.opts.external);
        this.stopFn = launched.stop;

        // ① noDefaults:见文件头。这是「不干扰用户」的前提,不是可调项。
        const browser = await chromium.connectOverCDP(launched.wsEndpoint, { noDefaults: true });
        this.browserRef = browser;
        // 用户随时可能把整个浏览器/环境关掉。不管的话,之后每一轮都会抛同一个连接错误,
        // 一路刷到他自己发现并点停止;这里一次性收尾并说明原因。
        browser.on('disconnected', () => {
            if (this.closing) {
                return;
            }
            logInfo('旁路监听:与浏览器的连接已断开(通常是环境被关掉了),监听结束。');
            this.opts.onDisconnected?.();
        });

        const contexts = browser.contexts();
        if (contexts.length === 0) {
            throw new Error('已连上浏览器,但它没有可用的浏览上下文,无法开启监听窗口。');
        }
        // 用**默认 context**,因为用户的登录态在里面。
        // (独立 context 的下载确实更好隔离,但那里是全新的、没登录 —— 监听场景用不了。)
        this.contextRef = contexts[0];
    }

    /** 断开连接。**不关浏览器、不归还环境** —— 那台机器是用户的 */
    async close(): Promise<void> {
        this.closing = true;
        if (this.browserRef) {
            // Playwright 的 browser.close() 对 connectOverCDP 得到的连接语义是「断开」,
            // 不会真去关别人的浏览器;这里仍显式包 catch,避免收尾异常盖过主流程。
            await this.browserRef.close().catch(() => undefined);
            this.browserRef = null;
        }
        // ⚠ 刻意**不调用** stopFn:那是「归还环境」的钩子,而这个浏览器根本不是我们启的。
        // 接管型 provider 的 stop() 本身也是空操作,这里连调都不调,是第二道保险。
        this.stopFn = null;
        this.contextRef = null;
    }
}
