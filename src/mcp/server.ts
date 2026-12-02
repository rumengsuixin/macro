// macro MCP 服务入口(stdio)。用法见 config.ts 的 USAGE 与 README「MCP 服务」一节。
// 第一个 import 必须是 stdout-guard:它把 stdout 收归协议专用,其余输出全部改到 stderr。
import { protocolStdout, setLogListener } from './stdout-guard';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseConfig, USAGE, type McpConfig } from './config';
import { RunManager } from './run-manager';
import { registerTools } from './tools';

const INSTRUCTIONS = [
    '本服务用 macro 项目的回放引擎跑网页宏,做网页验收。典型流程:',
    '1. macro_schema 看宏格式 → 2. macro_validate 静态检查 → 3. macro_run 开跑(立刻返回 runId)',
    '→ 4. macro_wait 等到 paused 或 finished → 暂停时可用 macro_inspect 看页面、macro_try_step 试步骤、做完准备后 macro_resume',
    '→ 5. macro_result 取结构化结果(includeImages=true 附失败截图)。',
    '步骤序号一律从 1 开始。宏文件和上传文件必须在服务的 allowedRoots 之内。',
].join('\n');

async function main(): Promise<void> {
    let cfg: McpConfig;
    try {
        cfg = parseConfig(process.argv.slice(2), process.env, process.cwd());
    } catch (e) {
        process.stderr.write(`[MCP] 启动参数有误:${(e as Error).message}\n${USAGE}\n`);
        process.exit(2);
    }
    if (cfg.rootsDefaulted) {
        process.stderr.write(`[MCP] 没有指定 allowedRoots,只允许启动目录:${cfg.allowedRoots[0]}\n`);
    }
    const manager = new RunManager(cfg);
    setLogListener((line) => manager.onLog(line));
    const n = manager.recoverInterrupted();
    if (n > 0) {
        process.stderr.write(`[MCP] 上次服务退出时有 ${n} 次运行没跑完,已标为「已中断」。\n`);
    }

    const server = new McpServer({ name: 'macro', version: '1.0.0' }, { instructions: INSTRUCTIONS });
    registerTools(server, manager, cfg);

    let exiting = false;
    const shutdown = async (why: string): Promise<void> => {
        if (exiting) return;
        exiting = true;
        process.stderr.write(`[MCP] ${why},正在停止所有运行并关闭浏览器……\n`);
        await manager.shutdown(10000);
        process.exit(0);
    };
    process.stdin.on('end', () => void shutdown('客户端断开'));
    process.stdin.on('close', () => void shutdown('客户端断开'));
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
        process.on(sig, () => void shutdown(`收到 ${sig}`));
    }

    const transport = new StdioServerTransport(process.stdin, protocolStdout);
    transport.onclose = (): void => void shutdown('连接关闭');
    await server.connect(transport);
    process.stderr.write(
        `[MCP] macro 服务已启动。允许目录:${cfg.allowedRoots.join(' ; ')};输出目录:${cfg.outputDir};` +
            `浏览器:${cfg.browser};缺省${cfg.headless ? '无头' : '有头'};同时最多 ${cfg.maxConcurrent} 个。\n`
    );
}

main().catch((e) => {
    process.stderr.write(`[MCP] 启动失败:${(e as Error).stack ?? e}\n`);
    process.exit(1);
});
