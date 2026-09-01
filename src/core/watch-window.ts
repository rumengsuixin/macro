// 旁路监听 · 窗口层:我们自己那一扇窗的全部机械动作(开 / 最小化 / 顶回满速 / 关)。
//
// 单独成一层,是为了让**窗口的寿命和任务的寿命脱钩**。
// 现在两者仍是 1:1(start 开、stop 关),但第 4 步的三态窗口池要的正是
// 「任务还活着,窗口却可以被收走再重建」—— 那件事只有在窗口不再是任务的私有字段时才做得成。
// 所以这一层刻意**不认识任务**:它不知道要采什么、多久采一次,只知道怎么弄出一扇不打扰人的窗。
//
// 三条实测结论都钉在这里(别照直觉改回去,详见 passive-watcher.ts 文件头):
//   · 必须 `Target.createTarget` 开**独立窗口**,不能 `context.newPage()`(那会在用户当前窗口插标签页)
//   · 必须最小化,否则新窗口盖住用户窗口 → 浏览器把**用户的页**降频(实测 30 次/3 秒 → 3 次)
//   · 最小化后必须给自己开 target 级焦点模拟,否则被降频的换成我们自己(实测 5/50、rAF 0)
import type { Page, CDPSession } from 'playwright';
import type { WatchHost } from './watch-host';
import { registerWatchTarget, unregisterWatchTarget } from './watch-registry';
import { logInfo, logError } from './logger';

/** 取页面句柄的等待上限:开窗是本地操作,超过这个时间基本就是出别的问题了 */
const HANDLE_TIMEOUT_MS = 15000;

/** 一扇属于我们自己的监听窗口(第 4 步窗口池里的「一个槽位」) */
export class WatchWindow {
    private constructor(
        private readonly host: WatchHost,
        /** Playwright 的页面句柄,采集用 */
        readonly page: Page,
        /** 这一页的 CDP 会话。下载捕获、焦点模拟都挂在它上面 —— **per-target,不外溢** */
        readonly session: CDPSession,
        /** 我们自己开的那个 target 的 id —— 收尾时只关它 */
        readonly targetId: string
    ) {}

    /**
     * 开一扇窗并让它进入「不打扰人、自己又不被降频」的状态。
     * 顺序有讲究:先最小化(它会让窗口进入「不可见」从而被降频),再开焦点模拟把降频顶回去。
     */
    static async open(host: WatchHost, url: string): Promise<WatchWindow> {
        const win = await WatchWindow.create(host, url);
        await win.minimize();
        await win.enableFocus();
        return win;
    }

    /**
     * 开一个属于我们自己的窗口,并拿到它的页面句柄。
     * 为什么不用 `context.newPage()`:那会在**用户当前的窗口**里插一个新标签页 —— 抢走他的视线,
     * 属于干扰型有感。CDP 的 `Target.createTarget` 才能指定 `newWindow`(独立窗口)与
     * `background`(不抢前台),这是 Playwright API 没有暴露的能力。
     */
    private static async create(host: WatchHost, url: string): Promise<WatchWindow> {
        const context = host.context;
        const before = new Set(context.pages());
        const bs = await host.newBrowserSession();
        const created = (await bs.send('Target.createTarget', {
            url,
            newWindow: true,
            background: true,
        })) as { targetId: string };
        const targetId = created.targetId;
        await bs.detach().catch(() => undefined);

        // 把 targetId 对应到 Playwright 的 Page 对象。
        // 不靠「URL 相同」或「新增的那个」来猜 —— 用户可能同时也在开页,而且目标站点会重定向,
        // URL 对不上。改为逐个建 CDPSession 反查 targetId,这是确定性匹配,无竞态。
        // (项目里 per-page CDP 会话去重用的也是这套 Target.getTargetInfo 反查。)
        const deadline = Date.now() + HANDLE_TIMEOUT_MS;
        while (Date.now() < deadline) {
            for (const p of context.pages()) {
                if (before.has(p)) {
                    continue; // 连接前就存在的页,一律是用户的,不碰
                }
                try {
                    const s = await context.newCDPSession(p);
                    const info = (await s.send('Target.getTargetInfo')) as {
                        targetInfo?: { targetId?: string };
                    };
                    if (info.targetInfo?.targetId === targetId) {
                        logInfo('旁路监听:已开出独立监听窗口(后台打开,不抢用户前台)。');
                        // 登记进「自家窗口登记处」:同一个主进程里的回放要靠它避开这扇窗,
                        // 否则回放挑目标页时可能挑中它,在我们的窗口里导航点击(见 watch-registry.ts)。
                        registerWatchTarget(targetId);
                        // 用户随手关掉这扇窗时也要注销 —— 否则登记表里留着一个已经不存在的 id,
                        // 回放会永远避让一扇根本不在的窗。
                        p.once('close', () => unregisterWatchTarget(targetId));
                        return new WatchWindow(host, p, s, targetId);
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

    /** 用户是不是把我们这扇窗手动关掉了 */
    isClosed(): boolean {
        return this.page.isClosed();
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
    private async minimize(): Promise<void> {
        try {
            const bs = await this.host.newBrowserSession();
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
     * 见 passive-watcher.ts 文件头②:noDefaults 关掉了 browser 级焦点模拟,后台窗口会被 Chrome
     * 降频到几乎不动;而这条命令是 target 级的,单独开只影响我们,用户的页不受任何影响(已实测)。
     * 失败不致命:降频只是让采集变慢/懒加载不触发,不影响正确性,故降级为警告继续跑。
     */
    private async enableFocus(): Promise<void> {
        try {
            await this.session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
            logInfo('旁路监听:已为监听窗口单独启用焦点模拟(避免后台降频;不影响用户页面)。');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logError(
                `旁路监听:为监听窗口启用焦点模拟失败,该窗口可能被浏览器降频、采集变慢:${msg}`
            );
        }
    }

    /**
     * 关掉这扇窗 —— **只关自己这一个 target**,用户的窗口一律不碰。
     * 用 browser 级 CDP 会话发命令,因为此刻 page 可能已被用户手动关掉。
     * 浏览器已经断开时直接跳过:窗口随浏览器一起没了,硬试只会打一条
     * 「关闭失败,请手动关闭」的误导日志 —— 那个窗口根本不存在了。
     */
    async close(): Promise<void> {
        // 无论下面走哪条分支,这扇窗都不再属于我们,登记先注销(幂等)
        unregisterWatchTarget(this.targetId);
        if (!this.host.isAlive()) {
            return;
        }
        // 用户自己把这扇窗关掉的情形:target 早已不存在,再发 closeTarget 只会换来
        // 「No target with given id found」,然后被下面的 catch 写成一条「关闭失败,请手动关闭」——
        // 而那扇窗恰恰是已经关好了的。同上一条,不存在的东西不必再关。
        if (this.page.isClosed()) {
            return;
        }
        try {
            const s = await this.host.newBrowserSession();
            await s.send('Target.closeTarget', { targetId: this.targetId });
            await s.detach().catch(() => undefined);
            logInfo('旁路监听:已关闭监听窗口。');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logError(`旁路监听:关闭监听窗口失败(可手动关闭该窗口):${msg}`);
        }
    }
}
