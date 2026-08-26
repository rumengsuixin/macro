// manual 提供方:直接接管一个「已经开着 CDP 端口」的浏览器,不调任何平台 API。
// 三重用途:① 接管没有 Local API 的浏览器(自己 --remote-debugging-port 起的 Chrome 等)
//          ② 让外部浏览器相关自检零商业软件依赖 ③ 不绑任何厂商的保底路径。
// 端点三种写法都吃:
//   ws://127.0.0.1:9222/devtools/browser/<id>  → 原样直连
//   http://127.0.0.1:9222                      → 原样交给 Playwright(它自己会查发现接口)
//   127.0.0.1:9222                             → 补成 http:// 再走上一条
import type { ExternalBrowserConfig } from '../macro-types';
import type { BrowserProvider, LaunchedBrowser } from './types';
import { registerBrowserProvider } from './index';
import { logInfo } from '../logger';

/** 探测 /json/version 的超时(毫秒)。只为「提前给出可读错误」,不是连接本身的超时 */
const PROBE_TIMEOUT_MS = 5000;

/** 归一用户填的端点:去尾斜杠 + 无协议前缀时补 http:// */
export function normalizeCdpEndpoint(raw: string): string {
    const s = (raw || '').trim().replace(/\/+$/, '');
    if (!s) {
        return '';
    }
    if (/^wss?:\/\//i.test(s) || /^https?:\/\//i.test(s)) {
        return s;
    }
    // 只填了 127.0.0.1:9222 这类主机端口:按 CDP 的 HTTP 发现端口处理
    return `http://${s}`;
}

/** 把连接失败翻译成可操作的中文提示(而不是干巴巴的 fetch failed) */
function describeProbeError(endpoint: string, err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    return (
        `连不上 CDP 端点(${endpoint}):${msg}。` +
        '请确认目标浏览器已带 --remote-debugging-port 启动,端口与地址填写正确;' +
        '地址建议写 IPv4 字面量 127.0.0.1,localhost 在部分机器会先解析到 ::1 而连不上。'
    );
}

/**
 * 对 http(s) 端点做一次发现探测:成功则日志打出浏览器版本(诊断价值),失败则抛可读错误。
 * ws(s) 端点无法 GET,跳过探测——连不上会在 connectOverCDP 阶段暴露。
 */
async function probe(endpoint: string): Promise<void> {
    if (!/^https?:\/\//i.test(endpoint)) {
        return;
    }
    let info: { Browser?: string; webSocketDebuggerUrl?: string };
    try {
        const res = await fetch(`${endpoint}/json/version`, {
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        info = (await res.json()) as { Browser?: string; webSocketDebuggerUrl?: string };
    } catch (err) {
        throw new Error(describeProbeError(endpoint, err));
    }
    logInfo(`外部浏览器(manual)探测成功:${info.Browser ?? '未知内核'} @ ${endpoint}`);
}

const manualProvider: BrowserProvider = {
    name: 'manual',
    label: '手动填 CDP 端点(通用)',

    async start(cfg: ExternalBrowserConfig): Promise<LaunchedBrowser> {
        const endpoint = normalizeCdpEndpoint(cfg.endpoint);
        if (!endpoint) {
            throw new Error('未填写 CDP 端点。请在「回放浏览器来源」里填入形如 http://127.0.0.1:9222 的地址。');
        }
        await probe(endpoint);
        return {
            wsEndpoint: endpoint,
            // 空操作:浏览器不是我们启的,就不该由我们关(用户可能还在里面干别的)
            stop: async (): Promise<void> => {
                logInfo('外部浏览器(manual):浏览器非本程序启动,回放结束不做关闭。');
            },
        };
    },
};

registerBrowserProvider(manualProvider);
