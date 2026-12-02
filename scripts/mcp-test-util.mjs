// MCP 自检公用:起陪练页 + 起 MCP 服务(官方客户端,stdio)+ 调工具的小工具。被 verify-mcp-*.mjs 引用。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const serverJs = path.join(root, 'dist', 'mcp', 'server.js');

export function makeChecker() {
    const state = { failures: 0 };
    const check = (cond, label) => {
        if (cond) {
            console.log(`  ✓ ${label}`);
        } else {
            state.failures += 1;
            console.log(`  ✗ ${label}`);
        }
    };
    return { check, state };
}

/** 临时允许目录(真实路径) */
export function makeTmp(prefix) {
    return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** 起 MCP 服务;返回 { client, transport, call, stderr(), close() } */
export async function startMcp(args) {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverJs, ...args],
        cwd: root,
        stderr: 'pipe',
        env: { ...process.env, MACRO_HEADLESS: '' },
    });
    let err = '';
    transport.stderr?.on('data', (d) => {
        err += d.toString();
    });
    const client = new Client({ name: 'verify-mcp', version: '1.0.0' });
    await client.connect(transport);
    /** 调工具:返回 { isError, json(第一段文字解析), text, images, raw } */
    const call = async (name, a = {}) => {
        const raw = await client.callTool({ name, arguments: a }, undefined, { timeout: 120000 });
        const texts = raw.content.filter((c) => c.type === 'text').map((c) => c.text);
        let json = null;
        try {
            json = JSON.parse(texts[0] ?? '');
        } catch {
            json = null;
        }
        return {
            isError: raw.isError === true,
            json,
            text: texts.join('\n'),
            images: raw.content.filter((c) => c.type === 'image'),
            raw,
        };
    };
    return {
        client,
        transport,
        call,
        stderr: () => err,
        close: () => client.close(),
    };
}

/** 当前名字里带 --remote-debugging-pipe 的浏览器进程 pid(Playwright 起的浏览器都带它) */
export async function browserPids() {
    const { execFileSync } = await import('node:child_process');
    try {
        if (process.platform === 'win32') {
            const out = execFileSync(
                'powershell.exe',
                [
                    '-NoProfile',
                    '-Command',
                    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*--remote-debugging-pipe*' } | ForEach-Object { $_.ProcessId }",
                ],
                { encoding: 'utf-8' }
            );
            return new Set(out.split(/\s+/).filter(Boolean).map(Number));
        }
        const out = execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf-8' });
        return new Set(
            out
                .split('\n')
                .filter((l) => l.includes('--remote-debugging-pipe'))
                .map((l) => Number(l.trim().split(/\s+/)[0]))
        );
    } catch {
        return new Set();
    }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
