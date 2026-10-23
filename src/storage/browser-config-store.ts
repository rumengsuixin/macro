// 浏览器登录态复用配置存储:以 JSON 文件保存 / 加载 BrowserConfig。
import fs from 'node:fs';
import { backupBrokenConfig, writeFileAtomic } from '../core/json-config';
import type { BrowserConfig, ExternalBrowserConfig } from '../core/macro-types';

/** 返回默认的外部浏览器配置(未启用时也存在,保证 UI 有初值可回填) */
function defaultExternal(): ExternalBrowserConfig {
    return {
        provider: 'adspower',
        endpoint: '',
        // 空串 = 自动探测:运行时先读 AdsPower 的 local_api 文件拿真实地址,再回退文档默认端口。
        // 刻意不预填 50325——端口每台机器可能不同,而**邻近端口上可能跑着 AdsPower 的其它内部服务**:
        // 那些服务根路径同样回 AdsPower 风格 JSON(看着像连上了),但所有 /api/... 一律 401,极难自查。
        apiBase: '',
        profileId: '',
        apiKey: '',
        closeOnFinish: true,
    };
}

/** 返回默认配置(全部开关关闭,profile 目录取传入的默认目录) */
function defaultConfig(defaultDir: string): BrowserConfig {
    return {
        launchMode: 'builtin',
        external: defaultExternal(),
        persistProfile: false,
        userDataDir: defaultDir,
        injectRecordingSession: false,
        injectRecordingLocalStorage: false,
        useSystemChrome: true,
    };
}

/** 逐字段归一 external 段:缺字段 / 类型不对一律回退默认,保证运行端拿到的全是合法值 */
function normalizeExternal(raw: unknown, fallback: ExternalBrowserConfig): ExternalBrowserConfig {
    const r = (raw ?? {}) as Partial<ExternalBrowserConfig>;
    return {
        provider:
            typeof r.provider === 'string' && r.provider.trim() ? r.provider.trim() : fallback.provider,
        endpoint: typeof r.endpoint === 'string' ? r.endpoint : fallback.endpoint,
        apiBase: typeof r.apiBase === 'string' ? r.apiBase.trim() : fallback.apiBase,
        profileId: typeof r.profileId === 'string' ? r.profileId : fallback.profileId,
        apiKey: typeof r.apiKey === 'string' ? r.apiKey : fallback.apiKey,
        closeOnFinish:
            typeof r.closeOnFinish === 'boolean' ? r.closeOnFinish : fallback.closeOnFinish,
    };
}

/**
 * 加载浏览器配置;文件不存在或损坏时回退到默认值。
 * @param filePath   配置文件路径(dataRoot/config/browser-config.json)
 * @param defaultDir 默认 profile 目录(<dataRoot>/browser-profile)
 */
export function loadBrowserConfig(filePath: string, defaultDir: string): BrowserConfig {
    const fallback = defaultConfig(defaultDir);
    try {
        if (!fs.existsSync(filePath)) {
            return fallback;
        }
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<BrowserConfig>;
        // 合并:缺字段用默认补齐,类型不对时回退默认,保证后续逻辑拿到合法值
        return {
            // 白名单归一:只有显式写 'external' 才走外部浏览器,其余(缺键/脏值/旧配置)一律 builtin。
            // 取向是「脏值绝不意外接管外部浏览器」——宁可回退到历史行为,也不让用户以为在用指纹浏览器。
            launchMode: raw.launchMode === 'external' ? 'external' : 'builtin',
            external: normalizeExternal(raw.external, fallback.external),
            persistProfile: typeof raw.persistProfile === 'boolean' ? raw.persistProfile : fallback.persistProfile,
            userDataDir:
                typeof raw.userDataDir === 'string' && raw.userDataDir.trim()
                    ? raw.userDataDir
                    : fallback.userDataDir,
            injectRecordingSession:
                typeof raw.injectRecordingSession === 'boolean'
                    ? raw.injectRecordingSession
                    : fallback.injectRecordingSession,
            injectRecordingLocalStorage:
                typeof raw.injectRecordingLocalStorage === 'boolean'
                    ? raw.injectRecordingLocalStorage
                    : fallback.injectRecordingLocalStorage,
            useSystemChrome:
                typeof raw.useSystemChrome === 'boolean' ? raw.useSystemChrome : fallback.useSystemChrome,
        };
    } catch (err) {
        // 坏 JSON 等异常:原样留档并报错,再回退默认,不阻断启动
        backupBrokenConfig(filePath, err);
        return fallback;
    }
}

/** 保存浏览器配置(4 空格缩进,原子写回) */
export function saveBrowserConfig(filePath: string, config: BrowserConfig): void {
    writeFileAtomic(filePath, JSON.stringify(config, null, 4));
}
