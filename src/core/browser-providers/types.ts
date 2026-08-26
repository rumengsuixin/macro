// 外部浏览器提供方(BrowserProvider)的接口定义。
// 存在意义:把「回放用哪个浏览器」与「宏怎么执行」解耦——回放端不再写死「自启 Playwright」这一条路,
// 可接管 AdsPower 等指纹浏览器(自带指纹伪装 / 代理 / 多账号登录态),也可接管任何开了 CDP 端口的浏览器。
// core 层零 Electron 依赖;一个实现只需回一个 CDP 端点 + 一个收尾钩子。
import type { ExternalBrowserConfig } from '../macro-types';

/** 一个已就绪的外部浏览器:CDP 端点 + 收尾钩子 */
export interface LaunchedBrowser {
    /** 交给 Playwright chromium.connectOverCDP 的地址(ws:// 或 http:// 均可) */
    wsEndpoint: string;
    /**
     * 收尾钩子,由 MacroRunner 的 finally 保证调用(含出错 / 用户停止路径)。
     * 语义是「归还环境」而非「关浏览器」:manual 是空操作(不是我们启的,不该我们关);
     * adspower 则必须调其 stop 接口——漏调会让平台一直认为该环境在运行,同一环境下次启动直接失败。
     */
    stop: () => Promise<void>;
}

/** 外部浏览器提供方 */
export interface BrowserProvider {
    /** 注册名,即配置里 external.provider 的取值 */
    readonly name: string;
    /** 中文展示名(UI 下拉用) */
    readonly label: string;
    /** 启动 / 连接到一个环境并拿到 CDP 端点;失败抛中文可读 Error */
    start(cfg: ExternalBrowserConfig): Promise<LaunchedBrowser>;
}
