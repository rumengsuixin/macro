// 自检:上传文件步骤 upload。
// 靶子是陪练页 scripts/acceptance-demo-server.mjs 的上传区(隐藏的 file input + 「选择文件」按钮,选完列出文件名和大小)。
// 覆盖:selector 直传隐藏 input / trigger 弹框两种写法各传两个文件并用 assert 查文件名;相对路径按 baseDir、
// 没 baseDir 按工作目录;文件不存在报出是哪个;日志格式;session 会话里可用;受回放档超时与出错策略约束;
// 命令行 run-macro.mjs 按宏文件所在目录解析相对路径。
// 用法:npm run build && node scripts/verify-upload-step.mjs
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startAcceptanceDemoServer } from './acceptance-demo-server.mjs';

process.env.MACRO_HEADLESS = '1';
const require = createRequire(import.meta.url);
const { MacroRunner } = require('../dist/core/macro-runner.js');
const { defaultProfile } = require('../dist/storage/replay-profile-store.js');
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-upload-'));
const errDir = path.join(tmp, 'errors');
const filesDir = path.join(tmp, '附件');
fs.mkdirSync(filesDir, { recursive: true });
fs.writeFileSync(path.join(filesDir, '报销单.txt'), '报销单内容');
fs.writeFileSync(path.join(filesDir, 'photo.png'), Buffer.alloc(123, 1));
const server = await startAcceptanceDemoServer(0);
const board = `${server.url}/`;

let failures = 0;
function check(cond, label) {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.log(`  ✗ ${label}`);
    }
}

/** 跑宏,同时收集引擎日志(检查日志格式用) */
async function run(macro, session) {
    const logs = [];
    const orig = console.log;
    const origErr = console.error;
    console.log = (...a) => {
        logs.push(a.join(' '));
        orig(...a);
    };
    console.error = (...a) => {
        logs.push(a.join(' '));
        origErr(...a);
    };
    try {
        const r = await new MacroRunner(errDir, 15000, undefined, session).run(macro);
        return { r, logs };
    } finally {
        console.log = orig;
        console.error = origErr;
    }
}

const listChecks = (names) => [
    { type: 'assert', check: 'count', selector: '[data-test="file-item"]', count: names.length },
    ...names.map((n, i) => ({
        type: 'assert',
        check: 'textEquals',
        selector: `[data-test="file-item"]:nth-child(${i + 1}) [data-test="file-name"]`,
        value: n,
    })),
];

try {
    console.log('① selector 直传隐藏的 file input,两个文件,相对路径按 baseDir 解析');
    {
        const { r, logs } = await run({
            name: '直传',
            version: 1,
            baseDir: filesDir,
            steps: [
                { type: 'goto', url: board },
                { type: 'upload', selector: '[data-test="file-input"]', files: ['报销单.txt', 'photo.png'] },
                ...listChecks(['报销单.txt', 'photo.png']),
                { type: 'assert', check: 'attrEquals', selector: '[data-test="file-item"]:nth-child(2) [data-test="file-size"]', attr: 'data-bytes', value: '123' },
            ],
        });
        check(r.verdict === 'pass', `通过(${r.assertions.filter((a) => !a.passed).map((a) => a.message).join(';') || '4 条检查全过'})`);
        check(
            logs.some((l) => l.includes('第 2 步:上传 2 个文件到 [data-test="file-input"]')),
            '日志写「第 2 步:上传 2 个文件到 <selector>」'
        );
    }

    console.log('② trigger 弹框写法(先等选文件框再点按钮),两个文件,绝对路径');
    {
        const { r } = await run({
            name: '弹框',
            version: 1,
            steps: [
                { type: 'goto', url: board },
                { type: 'upload', trigger: '[data-test="pick-file"]', files: [path.join(filesDir, 'photo.png'), path.join(filesDir, '报销单.txt')] },
                ...listChecks(['photo.png', '报销单.txt']),
            ],
        });
        check(r.verdict === 'pass', `通过(${r.assertions.filter((a) => !a.passed).map((a) => a.message).join(';') || '3 条检查全过'})`);
    }

    console.log('③ 文件不存在:这一步失败,报错写清是哪个文件');
    {
        const { r } = await run({
            name: '缺文件',
            version: 1,
            baseDir: filesDir,
            steps: [
                { type: 'goto', url: board },
                { type: 'upload', selector: '[data-test="file-input"]', files: ['报销单.txt', '不存在的.pdf'] },
            ],
        });
        check(r.ok === false && r.error?.stepIndex === 1 && r.error?.stepType === 'upload', `第 2 步 upload 失败(${r.error?.stepIndex},${r.error?.stepType})`);
        check(
            /不存在的\.pdf/.test(r.error?.message) && r.error.message.includes(path.join(filesDir, '不存在的.pdf')),
            `报错带文件名与解析后的路径:${r.error?.message}`
        );
    }

    console.log('④ 没有 baseDir 时相对路径按当前工作目录解析');
    {
        const cwd = process.cwd();
        process.chdir(filesDir);
        try {
            const { r } = await run({
                name: '工作目录',
                version: 1,
                steps: [
                    { type: 'goto', url: board },
                    { type: 'upload', selector: '[data-test="file-input"]', files: ['photo.png'] },
                    ...listChecks(['photo.png']),
                ],
            });
            check(r.verdict === 'pass', `通过(verdict=${r.verdict}${r.error ? ',' + r.error.message : ''})`);
        } finally {
            process.chdir(cwd);
        }
    }

    console.log('⑤ 在 session 切出来的会话里上传');
    {
        const { r } = await run({
            name: '会话里上传',
            version: 1,
            baseDir: filesDir,
            steps: [
                { type: 'goto', url: board },
                { type: 'session', name: 'b', url: board },
                { type: 'upload', trigger: '[data-test="pick-file"]', files: ['报销单.txt', 'photo.png'] },
                ...listChecks(['报销单.txt', 'photo.png']),
                { type: 'session', name: 'default' },
                { type: 'assert', check: 'count', selector: '[data-test="file-item"]', count: 0 },
            ],
        });
        check(r.verdict === 'pass', `会话 b 里传上、default 会话不受影响(${r.assertions.filter((a) => !a.passed).map((a) => a.message).join(';') || '全过'})`);
    }

    console.log('⑥ 受回放档约束:出错策略 skip 跳过失败的上传;按类型超时生效');
    {
        const profile = defaultProfile();
        profile.onErrorByType = { upload: 'skip' };
        const { r } = await run(
            {
                name: '出错跳过',
                version: 1,
                baseDir: filesDir,
                steps: [
                    { type: 'goto', url: board },
                    { type: 'upload', selector: '[data-test="file-input"]', files: ['没有这个.txt'] },
                    { type: 'assert', check: 'count', selector: '[data-test="file-item"]', count: 0 },
                ],
            },
            { replayProfile: profile }
        );
        check(r.ok === true && r.verdict === 'pass', `upload 按 skip 跳过后继续跑(ok=${r.ok},verdict=${r.verdict})`);

        const p2 = defaultProfile();
        p2.stepTimeoutMs = { upload: 800 };
        const t0 = Date.now();
        const { r: r2 } = await run(
            {
                name: '按类型超时',
                version: 1,
                baseDir: filesDir,
                // 点标题不会弹选文件框:等 filechooser 应在 800 毫秒后超时,而不是全局的 15 秒
                steps: [
                    { type: 'goto', url: board },
                    { type: 'upload', trigger: '[data-test="title"]', files: ['photo.png'] },
                ],
            },
            { replayProfile: p2 }
        );
        const used = Date.now() - t0;
        check(r2.ok === false && r2.error?.stepType === 'upload' && used < 10000, `800 毫秒超时生效(总用时 ${used} 毫秒,${r2.error?.message?.split('\n')[0]})`);
    }

    console.log('⑦ 命令行 run-macro.mjs:相对路径按宏文件所在目录解析,退出码 0');
    {
        const macroFile = path.join(filesDir, '上传宏.json');
        fs.writeFileSync(
            macroFile,
            JSON.stringify({
                name: '命令行上传',
                version: 1,
                steps: [
                    { type: 'goto', url: board },
                    { type: 'upload', selector: '[data-test="file-input"]', files: ['报销单.txt', 'photo.png'] },
                    ...listChecks(['报销单.txt', 'photo.png']),
                ],
            })
        );
        // 用异步 spawn:陪练页跑在本进程里,spawnSync 会卡住事件循环,子进程的请求就没人应答
        const res = await new Promise((resolve) => {
            const child = spawn(
                process.execPath,
                [path.join(root, 'scripts', 'run-macro.mjs'), macroFile, '--headless', '--errors-dir', errDir],
                { cwd: tmp }
            );
            let stdout = '';
            child.stdout.setEncoding('utf-8');
            child.stdout.on('data', (d) => (stdout += d));
            const timer = setTimeout(() => child.kill(), 120000);
            child.on('close', (status) => {
                clearTimeout(timer);
                resolve({ status, stdout });
            });
        });
        const lastLine = (res.stdout || '').trim().split('\n').pop();
        check(res.status === 0 && lastLine === '验收结果:通过', `退出码 ${res.status},末行「${lastLine}」`);
    }
} finally {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? '\n全部通过。' : `\n有 ${failures} 项未通过。`);
process.exit(failures === 0 ? 0 : 1);
