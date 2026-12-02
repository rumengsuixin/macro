// MCP 服务启动配置:命令行参数优先,其次环境变量,最后缺省值。
import fs from 'node:fs';
import path from 'node:path';
import { realResolve } from './paths';

export interface McpConfig {
    /** 允许读取宏文件 / 上传文件的根目录(已解析为真实绝对路径) */
    allowedRoots: string[];
    /** 报告、截图、日志放在哪 */
    outputDir: string;
    /** chrome = 优先本机 Chrome/Edge,装不了回退自带 Chromium;chromium = 只用自带 Chromium */
    browser: 'chrome' | 'chromium';
    /** 缺省无头还是有头(macro_run 可逐次覆盖) */
    headless: boolean;
    /** 同时最多跑几个宏 */
    maxConcurrent: number;
    /** 没写 allowedRoots、用了启动目录时为 true(启动时在 stderr 提示) */
    rootsDefaulted: boolean;
}

export const USAGE =
    '用法:node dist/mcp/server.js [--allowed-root <目录>]... [--output-dir <目录>] ' +
    '[--browser chrome|chromium] [--headless|--headed] [--max-concurrent <n>]\n' +
    '环境变量:MACRO_MCP_ALLOWED_ROOTS(多个用 ' +
    path.delimiter +
    ' 分隔)、MACRO_MCP_OUTPUT_DIR、MACRO_MCP_BROWSER、MACRO_MCP_HEADLESS=1|0、MACRO_MCP_MAX_CONCURRENT';

/** 解析配置;参数不合法时抛中文 Error */
export function parseConfig(argv: string[], env: NodeJS.ProcessEnv, cwd: string): McpConfig {
    const roots: string[] = [];
    let outputDir: string | undefined;
    let browser: string | undefined;
    let headless: boolean | undefined;
    let maxConcurrent: string | undefined;
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        const next = (): string => {
            const v = argv[i + 1];
            if (v === undefined || v.startsWith('--')) {
                throw new Error(`参数 ${a} 后面要跟一个值。`);
            }
            i += 1;
            return v;
        };
        if (a === '--allowed-root') roots.push(next());
        else if (a === '--output-dir') outputDir = next();
        else if (a === '--browser') browser = next();
        else if (a === '--headless') headless = true;
        else if (a === '--headed') headless = false;
        else if (a === '--max-concurrent') maxConcurrent = next();
        else throw new Error(`不认识的参数:${a}`);
    }

    if (roots.length === 0 && env.MACRO_MCP_ALLOWED_ROOTS) {
        roots.push(...env.MACRO_MCP_ALLOWED_ROOTS.split(path.delimiter).filter((s) => s.trim() !== ''));
    }
    const rootsDefaulted = roots.length === 0;
    if (rootsDefaulted) {
        roots.push(cwd);
    }
    const allowedRoots = roots.map((r) => {
        const abs = path.resolve(cwd, r);
        let st: fs.Stats;
        try {
            st = fs.statSync(abs);
        } catch {
            throw new Error(`允许目录 allowedRoots 里的「${r}」不存在。`);
        }
        if (!st.isDirectory()) {
            throw new Error(`允许目录 allowedRoots 里的「${r}」不是目录。`);
        }
        return realResolve(abs);
    });

    outputDir = outputDir ?? env.MACRO_MCP_OUTPUT_DIR;
    const out = outputDir ? path.resolve(cwd, outputDir) : path.join(allowedRoots[0], '.macro-mcp');

    browser = browser ?? env.MACRO_MCP_BROWSER ?? 'chrome';
    if (browser !== 'chrome' && browser !== 'chromium') {
        throw new Error(`浏览器选项 browser 只能是 chrome 或 chromium,实际是「${browser}」。`);
    }

    if (headless === undefined && env.MACRO_MCP_HEADLESS !== undefined && env.MACRO_MCP_HEADLESS !== '') {
        if (env.MACRO_MCP_HEADLESS !== '1' && env.MACRO_MCP_HEADLESS !== '0') {
            throw new Error(`环境变量 MACRO_MCP_HEADLESS 只能是 1 或 0,实际是「${env.MACRO_MCP_HEADLESS}」。`);
        }
        headless = env.MACRO_MCP_HEADLESS === '1';
    }

    const mcText = maxConcurrent ?? env.MACRO_MCP_MAX_CONCURRENT ?? '1';
    const mc = Number(mcText);
    if (!Number.isInteger(mc) || mc < 1) {
        throw new Error(`同时运行数 max-concurrent 应该是不小于 1 的整数,实际是「${mcText}」。`);
    }

    return {
        allowedRoots,
        outputDir: out,
        browser,
        headless: headless ?? false,
        maxConcurrent: mc,
        rootsDefaulted,
    };
}
