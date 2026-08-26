// AdsPower 提供方:经其「本地 API」启动 / 关闭一个指纹环境,拿到 CDP 端点供 Playwright 接管。
//
// 契约出处:官方文档 localapi-doc-en.adspower.com(Open Browser / API Overview / Code Samples 三页)
// 与官方仓库 github.com/AdsPower/localAPI,核对于 2026-08-26。
// **接管方式是官方主推用法,不是绕路**:官方 Code Samples 页就有 Playwright 示例,与本实现逐条一致——
//   connectOverCDP(data.ws.puppeteer) → browser.contexts()[0](复用已有会话而非新建)→ 取页;
//   认证头亦为 Authorization: Bearer <apiKey>。data.ws 对象本就为此设计:selenium 键给 Selenium 的
//   debuggerAddress,puppeteer 键给 Puppeteer/Playwright 的 CDP 连接。
// ⚠️ 准入门槛官方两处口径不一:API Overview 说「付费版」,GitHub README 说「团队协作版」。
//   无法从文档判定孰为现行,故连接失败时的提示里不下断言,只引导用户自查客户端与套餐。
// 端口以本机客户端「设置 → Local API」显示为准(官方默认 local.adspower.net:50325 或 localhost:50325)。
//   GET {apiBase}/api/v1/browser/start?user_id=<环境编号>&open_tabs=1
//     → 成功 {code:0, data:{ws:{puppeteer,selenium}, debug_port, webdriver}, msg:"success"}
//     → 失败 {code:-1, data:{}, msg:"failed"}
//   GET {apiBase}/api/v1/browser/stop?user_id=<环境编号>
//   open_tabs:0=打开平台/历史页(默认) 1=不打开(需客户端 V2.4.2.9+);低版本会忽略该参数,不影响启动。
//
// 三个反直觉点(踩过就知道):
//   ① 失败时 HTTP 仍是 200 —— 必须判 body 的 code(非 0 即失败),不能只判状态码;
//   ② 客户端开启「安全验证」后,**所有**调用都要求 Authorization: Bearer <apiKey>,不带一律被拒;
//      未开启时不需要,故 apiKey 留空即不发该头(发空头反而可能被判非法);
//   ③ 限速按环境数分级(0-200 环境 2 次/秒、200-5000 是 5、更多是 10;v2.8.2.1 起),
//      **另有一个端点子集固定 1 次/秒**——官方把该子集列成图片、文本版拿不到,无法确认 start/stop
//      是否在内。故这里取最严的 1 次/秒(间隔 1.1s)保守串行:慢一点总好过被拒。
// 零新依赖:Electron 33 → Node 20,fetch / AbortSignal.timeout 均为内置(同 runtime-client.ts)。
import type { ExternalBrowserConfig } from '../macro-types';
import type { BrowserProvider, LaunchedBrowser } from './types';
import { registerBrowserProvider } from './index';
import { logInfo } from '../logger';

/** 单次请求超时(毫秒)。启动一个环境要拉起整个浏览器,给足时间 */
const REQ_TIMEOUT_MS = 60000;
/** 两次调用之间的最小间隔(毫秒)。取官方最严档 1 次/秒 + 余量,理由见文件头③ */
const MIN_INTERVAL_MS = 1100;
/** 默认基址。刻意写 IPv4 字面量:localhost 在部分机器先解析到 ::1,而服务发布在 IPv4 */
export const ADSPOWER_DEFAULT_API_BASE = 'http://127.0.0.1:50325';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 上一次调用完成的时刻(毫秒时间戳) */
let lastCallAt = 0;
/** 串行链:所有调用排队通过,保证任意时刻只有一个在途 */
let chain: Promise<unknown> = Promise.resolve();

/**
 * 串行 + 最小间隔地执行一次调用。
 * 链上一环失败不能让后续排队者一起崩,故挂 catch 把链«洗干净»后再续。
 */
function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(async () => {
        const wait = MIN_INTERVAL_MS - (Date.now() - lastCallAt);
        if (wait > 0) {
            await sleep(wait);
        }
        try {
            return await fn();
        } finally {
            lastCallAt = Date.now();
        }
    });
    chain = run.catch(() => undefined);
    return run;
}

/** AdsPower 本地 API 的统一响应包 */
interface AdsPowerResp<T> {
    code: number;
    msg?: string;
    data?: T;
}

/** 启动接口返回的数据段(只取我们要的字段) */
interface StartData {
    ws?: { puppeteer?: string; selenium?: string };
    debug_port?: string;
}

/** 把连接失败翻译成可操作的中文提示(而不是干巴巴的 fetch failed) */
function describeConnError(apiBase: string, err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    return (
        `连不上 AdsPower 本地 API(${apiBase}):${msg}。` +
        '请确认 AdsPower 客户端已启动并已登录,' +
        '且「设置 → Local API」中显示的端口与此处填写的一致;' +
        '地址建议写 IPv4 字面量 127.0.0.1,localhost 在部分机器会先解析到 ::1 而连不上;' +
        '若客户端已开启「安全验证」,还需在配置里填写接口密钥(API Key)。'
    );
}

/** 调一次本地 API。连接失败 / HTTP 非 2xx / code!=0 一律抛中文可读 Error */
async function call<T>(apiBase: string, pathAndQuery: string, apiKey: string): Promise<T | undefined> {
    const url = `${apiBase}${pathAndQuery}`;
    // 仅在填了密钥时才发认证头:没开安全验证的实例不需要它,发一个空 Bearer 反而可能被判非法
    const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    let res: Response;
    try {
        res = await fetch(url, { headers, signal: AbortSignal.timeout(REQ_TIMEOUT_MS) });
    } catch (err) {
        throw new Error(describeConnError(apiBase, err));
    }
    if (!res.ok) {
        // 401/403 是「安全验证已开启但没带对密钥」的明确信号,直接翻译成可操作的中文,
        // 而不是甩一个 HTTP 状态码让用户自己猜(这类提示的价值全在「下一步做什么」)。
        if (res.status === 401 || res.status === 403) {
            throw new Error(
                `AdsPower 拒绝了本次调用(HTTP ${res.status}):` +
                    (apiKey
                        ? '接口密钥不正确或已失效。请到 AdsPower 客户端重新复制 API Key 后填入「接口密钥」。'
                        : '该客户端已开启「安全验证」,所有接口调用都必须带接口密钥。' +
                          '请到 AdsPower 客户端取得 API Key,填入配置里的「接口密钥」一栏。')
            );
        }
        throw new Error(`AdsPower 本地 API 返回 HTTP ${res.status}(${url})。`);
    }
    let body: AdsPowerResp<T>;
    try {
        body = (await res.json()) as AdsPowerResp<T>;
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`AdsPower 本地 API 响应不是合法 JSON(${url}):${msg}`);
    }
    // 反直觉点①:失败时 HTTP 仍是 200,真正的成败看 code
    if (body.code !== 0) {
        throw new Error(`AdsPower 本地 API 报错(code=${body.code}):${body.msg || '无错误信息'}`);
    }
    return body.data;
}

/** 归一基址:空则用默认,并去掉末尾斜杠 */
export function resolveApiBase(raw: string): string {
    const s = (raw || '').trim().replace(/\/+$/, '');
    return s || ADSPOWER_DEFAULT_API_BASE;
}

const adsPowerProvider: BrowserProvider = {
    name: 'adspower',
    label: 'AdsPower(指纹浏览器)',

    async start(cfg: ExternalBrowserConfig): Promise<LaunchedBrowser> {
        const apiBase = resolveApiBase(cfg.apiBase);
        const profileId = (cfg.profileId || '').trim();
        const apiKey = (cfg.apiKey || '').trim();
        // HTTP 头只接受可打印 ASCII;密钥里混进中文/全角字符(多半是粘贴串了)会让 fetch 抛
        // "Cannot convert argument to a ByteString" —— 那个错谁也看不懂,这里提前拦下换成人话。
        if (apiKey && !/^[ -~]*$/.test(apiKey)) {
            throw new Error('接口密钥含有非法字符(只允许英文、数字与常见符号)。请重新从 AdsPower 客户端复制 API Key。');
        }
        if (!profileId) {
            throw new Error('未填写 AdsPower 环境编号(user_id)。请在「回放浏览器来源」里填入要使用的环境编号。');
        }
        logInfo(`AdsPower:正在启动环境 ${profileId}(${apiBase})……`);
        // open_tabs=1:不打开平台首页与历史标签,减少无关页面干扰回放取页
        const data = await serialize(() =>
            call<StartData>(
                apiBase,
                `/api/v1/browser/start?user_id=${encodeURIComponent(profileId)}&open_tabs=1`,
                apiKey
            )
        );
        const ws = data?.ws?.puppeteer;
        if (!ws) {
            throw new Error(
                `AdsPower 环境 ${profileId} 启动成功但未返回 CDP 地址(ws.puppeteer 为空),无法接管。`
            );
        }
        logInfo(`AdsPower:环境 ${profileId} 已就绪,CDP=${ws}`);
        return {
            wsEndpoint: ws,
            stop: async (): Promise<void> => {
                if (!cfg.closeOnFinish) {
                    logInfo(`AdsPower:按配置保留环境 ${profileId} 不关闭(回放结束关闭环境=关)。`);
                    return;
                }
                await serialize(() =>
                    call(apiBase, `/api/v1/browser/stop?user_id=${encodeURIComponent(profileId)}`, apiKey)
                );
                logInfo(`AdsPower:环境 ${profileId} 已关闭。`);
            },
        };
    },
};

registerBrowserProvider(adsPowerProvider);
