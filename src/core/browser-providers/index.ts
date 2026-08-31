// 外部浏览器提供方注册表:一张「name → provider」的 Map,照 post-processors/index.ts 的轻量注册表范式。
// 新增一家指纹浏览器 = 加一个实现文件 + 本文件末尾一行 import,回放引擎零改动。
import type { ExternalBrowserConfig } from '../macro-types';
import type { BrowserProvider, LaunchedBrowser } from './types';

const registry = new Map<string, BrowserProvider>();

/** 注册一个提供方(同名重复注册以最后一次为准;自检可借此注入假 provider) */
export function registerBrowserProvider(provider: BrowserProvider): void {
    registry.set(provider.name, provider);
}

/** 按名取提供方;未注册返回 null */
export function getBrowserProvider(name: string): BrowserProvider | null {
    return registry.get(name) ?? null;
}

/** 列出全部已注册提供方的元数据(供 UI 渲染下拉;注册顺序即展示顺序) */
export function listBrowserProviders(): Array<{ name: string; label: string }> {
    return [...registry.values()].map((p) => ({ name: p.name, label: p.label }));
}

/** 按配置启动外部浏览器。未知 provider 直接抛中文错误(而非静默回退自启,免得用户以为在用指纹浏览器) */
export async function startExternalBrowser(cfg: ExternalBrowserConfig): Promise<LaunchedBrowser> {
    const provider = getBrowserProvider(cfg.provider);
    if (!provider) {
        const known = listBrowserProviders().map((p) => p.name).join(' / ') || '(无)';
        throw new Error(`未知的外部浏览器提供方「${cfg.provider}」,当前已注册:${known}`);
    }
    return provider.start(cfg);
}

export type { BrowserProvider, LaunchedBrowser } from './types';

// 自注册内置提供方(import 即触发其 registerBrowserProvider 调用)
import './manual';
import './adspower';
import './adspower-attach';
