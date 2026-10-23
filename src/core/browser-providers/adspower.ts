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
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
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
 *
 * 导出给 `adspower-attach`(旁路监听用的接管型 provider)共用:限速是**整个客户端**的约束,
 * 两个 provider 必须共享同一条串行链——各自维护一条,合起来就会超过 1 次/秒被拒。
 */
export function serialize<T>(fn: () => Promise<T>): Promise<T> {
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

/**
 * 填的地址是不是指向**这台机器**。不是 = 用户在试图连另一台机器,失败原因与本地场景完全不同。
 * ⚠️ 不能只认字面回环:很多人习惯填本机的局域网 IP(如 192.168.1.84),那仍旧是这台机器、
 * 接管完全成立。只认 127.0.0.1/localhost 会把这种填法误判成远程,进而把刚起好的环境关掉并报错。
 * 故这里把本机所有网卡地址(局域网 IP、VPN 虚拟网卡等)与主机名一并算作本机。
 */
export function isThisMachine(apiBase: string): boolean {
    try {
        const host = new URL(apiBase).hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (host === 'localhost' || host === '::1' || /^127\./.test(host)) return true;
        if (host.startsWith('local.adspower.')) return true;
        if (host === os.hostname().toLowerCase()) return true;
        for (const list of Object.values(os.networkInterfaces())) {
            for (const ni of list ?? []) {
                // IPv6 链路本地地址带 %网卡 后缀,比对前剥掉
                if ((ni.address || '').toLowerCase().replace(/%.*$/, '') === host) return true;
            }
        }
        return false;
    } catch {
        return true; // 解析不了就按本地处置(提示更常用)
    }
}

/**
 * 把连接失败翻译成可操作的中文提示(而不是干巴巴的 fetch failed)。
 * **按「本机 / 远程」分两套说辞**——同一句「建议写 127.0.0.1」在远程场景是纯添乱:
 * 用户明明想连另一台机器,却被建议改回本机地址。远程连不上几乎必然是「只绑回环」导致的,
 * 那是架构问题,不是填错地址。
 */
function describeConnError(apiBase: string, err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    if (!isThisMachine(apiBase)) {
        return (
            `连不上 AdsPower 本地 API(${apiBase}):${msg}。` +
            '看地址是想连**另一台机器**。接口本身是对局域网开放的(实测监听 0.0.0.0),' +
            '所以这多半是**端口填错**——端口每台机器都不同,须读那台机器的 ' +
            '%APPDATA%\adspower_global\cwd_global\source\local_api 文件才知道(本机可自动探测,远程只能手抄);' +
            '也可能是那台机器的防火墙拦了入站。' +
            '⚠️ 但即便接口连通了,**接管仍会在下一步失败**:AdsPower 返回的调试端点是对方的 127.0.0.1,' +
            '而浏览器调试端口只绑对方回环、且每次启动都不同(实测)。故远程方案不成立,' +
            '推荐把本程序装到那台机器上运行——详见《外部浏览器接入》文档「局域网远程」一节。'
        );
    }
    return (
        `连不上 AdsPower 本地 API(${apiBase}):${msg}。` +
        '请确认 AdsPower 客户端已启动并已登录;' +
        '**接口地址建议留空让程序自动探测**(端口每台机器不同,且邻近端口上可能跑着 AdsPower 的其它内部服务,' +
        '手填极易连到那些服务上——表现为能连通但所有调用都被拒);' +
        '确需手填时以「设置 → Local API」显示为准,并写 127.0.0.1 而非 localhost;' +
        '若客户端已开启「安全验证」,还需在配置里填写接口密钥(API Key)。'
    );
}

/**
 * 调一次本地 API。连接失败 / HTTP 非 2xx / code!=0 一律抛中文可读 Error。
 * 导出给 `adspower-attach` 共用:错误翻译(密钥、端口、远程机)那一整套经验没必要抄第二遍。
 */
export async function call<T>(apiBase: string, pathAndQuery: string, apiKey: string): Promise<T | undefined> {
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

/**
 * 官方 local_api 文件的候选路径(按平台)。AdsPower 把**当前实际的接口地址**写在这个文件里,
 * 官方文档也明确建议「读 local_api 文件获取接口访问地址」。
 *
 * 为什么必须支持它:端口不是固定的 50325——实测某机器上真实端口是 50400,而 50325 之类的
 * 邻近端口上可能跑着 AdsPower 的**其它内部服务**:那些服务根路径同样回 AdsPower 风格的 JSON
 * (看起来像连上了),但所有 /api/... 一律 401 Forbidden。只看「有没有响应」根本分辨不出来,
 * 照默认端口猜必然踩坑。
 */
function localApiFileCandidates(): string[] {
    const home = os.homedir();
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const tail = path.join('adspower_global', 'cwd_global', 'source', 'local_api');
    return [
        path.join(appData, tail), // Windows
        path.join(home, '.config', tail), // Linux(官方文档给出的路径)
        path.join(home, 'Library', 'Application Support', tail), // macOS
    ];
}

/**
 * 从 local_api 文件读出接口地址;读不到返回空串(调用方回退默认端口)。
 * 文件内容形如 `http://local.adspower.com:50400/`,取其端口、主机换成 IPv4 字面量
 * (官方域名解析结果不可控,127.0.0.1 最稳)。
 */
export function discoverApiBaseFromFile(): string {
    for (const file of localApiFileCandidates()) {
        try {
            if (!fs.existsSync(file)) {
                continue;
            }
            const raw = fs.readFileSync(file, 'utf-8').trim();
            const m = /^https?:\/\/([^:/]+)(?::(\d+))?/i.exec(raw);
            if (!m) {
                continue;
            }
            const port = m[2] || '80';
            const base = `http://127.0.0.1:${port}`;
            logInfo(`AdsPower:已从 local_api 文件探测到接口地址 ${base}(原文 ${raw},来源 ${file})`);
            return base;
        } catch {
            /* 读不了就试下一个候选路径 */
        }
    }
    return '';
}

/**
 * 取出并校验接口密钥(两个 provider 共用)。
 * HTTP 头只接受可打印 ASCII;密钥里混进中文/全角字符(多半是粘贴串了)会让 fetch 抛
 * "Cannot convert argument to a ByteString" —— 那个错谁也看不懂,这里提前拦下换成人话。
 */
export function readApiKey(cfg: ExternalBrowserConfig): string {
    const apiKey = (cfg.apiKey || '').trim();
    if (apiKey && !/^[ -~]*$/.test(apiKey)) {
        throw new Error('接口密钥含有非法字符(只允许英文、数字与常见符号)。请重新从 AdsPower 客户端复制 API Key。');
    }
    return apiKey;
}

/**
 * 「接口在远程机 + 调试端点却指向回环」= 接管必然失败(两个 provider 共用):那个 127.0.0.1 指的是
 * **对方机器**,我们照字面连过去只会连到本机的同号端口(通常空着)→ ECONNREFUSED。Playwright 抛的是
 * 原始网络错误,看不出根因,故拿到端点后先用它判一下,命中就提前拦下说清楚。
 */
export function isRemoteLoopbackWs(apiBase: string, ws: string): boolean {
    return !isThisMachine(apiBase) && /^wss?:\/\/(127\.0\.0\.1|localhost|\[?::1\]?)[:/]/i.test(ws);
}

/**
 * isRemoteLoopbackWs 命中时的提示。head = 环境此刻的状态(各 provider 说法不同),
 * aftermath = 对环境做了什么(自己启动的已自动关闭 / 用户自己开的则没动它)。
 */
export function remoteLoopbackMessage(head: string, ws: string, aftermath: string): string {
    return (
        `${head},但**无法接管**:` +
        `它返回的调试端点是 ${ws},其中的 127.0.0.1 指的是那台机器自己,` +
        '本机连过去只会连到本机的同号端口(空的)。' +
        '浏览器调试端口只绑对方回环、且每次启动都不同,无法通过配置绕开。' +
        aftermath +
        '请把本程序装到 AdsPower 所在的那台机器上运行——详见《外部浏览器接入》文档「局域网远程」一节。'
    );
}

/** 归一基址:空则用默认,并去掉末尾斜杠 */
export function resolveApiBase(raw: string): string {
    const s = (raw || '').trim().replace(/\/+$/, '');
    if (s) {
        return s; // 用户显式填了就听用户的
    }
    // 留空 = 自动探测:先读官方 local_api 文件(真实端口每台机器不同),再回退到文档默认端口
    return discoverApiBaseFromFile() || ADSPOWER_DEFAULT_API_BASE;
}

const adsPowerProvider: BrowserProvider = {
    name: 'adspower',
    label: 'AdsPower(指纹浏览器)',

    async start(cfg: ExternalBrowserConfig): Promise<LaunchedBrowser> {
        const apiBase = resolveApiBase(cfg.apiBase);
        const profileId = (cfg.profileId || '').trim();
        const apiKey = readApiKey(cfg);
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
        // 远程接口 + 回环调试端点 = 接管必然失败(见 isRemoteLoopbackWs)。
        // 注意此时环境**已经起来了**:必须先把它关掉再抛错——否则对方机器上会留一个开着的浏览器,
        // 且下次启动同一环境会因「已在运行」而失败(调用方的 finally 拿不到句柄,指望不上)。
        if (isRemoteLoopbackWs(apiBase, ws)) {
            await serialize(() =>
                call(apiBase, `/api/v1/browser/stop?user_id=${encodeURIComponent(profileId)}`, apiKey)
            ).catch(() => undefined);
            throw new Error(
                remoteLoopbackMessage(
                    `环境 ${profileId} 已在远程机器(${apiBase})上启动`,
                    ws,
                    '(该环境已自动关闭,未留残留。)'
                )
            );
        }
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
