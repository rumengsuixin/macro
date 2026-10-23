// 统一测试入口:按分组顺序跑 scripts/ 下的自检,汇总通过 / 失败 / 耗时。
//
//   npm test                     先 build,再跑 unit + e2e + chrome(本机不联网能跑的全部)
//   npm run test:unit            只跑 unit(纯逻辑、不开浏览器,最快,任何机器都能跑)
//   node scripts/run-tests.mjs net               只跑要访问真实网站的
//   node scripts/run-tests.mjs e2e --filter resend  只跑名字含 resend 的
//   node scripts/run-tests.mjs --list            只列出分组,不跑
//   --no-build                   跳过 build(刚 build 过时省时间)
//
// 分组说明(每个自检归哪组只在下面 GROUPS 里写一处):
//   unit       纯逻辑 / 读写临时文件 / 本机假服务,不开浏览器
//   e2e        开 Playwright 自带的无头 Chromium + 本机测试页,不联网
//   chrome     要用本机安装的 Chrome(旁路监听那批,路径写死 Windows),不联网
//   net        要访问真实网站(toscrape 演示站)
//   manual     要真实外部软件或窗口(AdsPower 环境 / Electron / AI 网关 / 银行 exe),不自动跑
//   experiment 早期可行性实验,不测产品代码,不自动跑
//
// 逐个顺序跑、不并发:部分自检用了固定端口,并发会互相抢。
// 每个自检的完整输出写到 test-results/<名字>.log(已 gitignore),失败时这里只打印末尾几行。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const scriptsDir = path.join(root, 'scripts');
const resultsDir = path.join(root, 'test-results');

const GROUPS = {
    unit: [
        'verify-1epin-transform',
        'verify-adspower-attach-remote',
        'verify-bank-config-override',
        'verify-bank-template',
        'verify-block-match',
        'verify-browser-provider',
        'verify-captures',
        'verify-config-atomic',
        'verify-config-center',
        'verify-export-rows-excel',
        'verify-field-transform',
        'verify-glob-cache',
        'verify-hooks',
        'verify-merge',
        'verify-merge-config',
        'verify-record-body-index',
        'verify-request-rewrite',
        'verify-response-body-rewrite',
        'verify-response-rewrite',
        'verify-response-trigger',
        'verify-row-diff',
        'verify-section-toggle',
        'verify-selector-class',
        'verify-timeline-recorder',
        'verify-var-capture',
        'verify-watch-ipc',
        'verify-watch-scheduler',
        'verify-watch-tasks',
    ],
    e2e: [
        'verify-1epin-selectors',
        'verify-batch-extract',
        'verify-block-hold',
        'verify-block-intercept',
        'verify-body-replace',
        'verify-cancel',
        'verify-capture-trigger-same-response',
        'verify-detail-list',
        'verify-dump-body',
        'verify-error-screenshot',
        'verify-external-browser-replay',
        'verify-form-json-append-replay',
        'verify-hotreload',
        'verify-js-hook',
        'verify-jshook-gate',
        'verify-list-action-action-filter',
        'verify-list-action-filter',
        'verify-list-action-multi',
        'verify-pagination-append',
        'verify-pagination-unlimited',
        'verify-popup-refocus',
        'verify-popup-wait',
        'verify-record-body',
        'verify-record-network',
        'verify-replay-intercept',
        'verify-replay-profile',
        'verify-request-header-replay',
        'verify-resend',
        'verify-resend-headers',
        'verify-resend-replace',
        'verify-response-body-replay',
        'verify-response-header-replay',
        'verify-response-trigger-hop',
        'verify-response-trigger-replay',
        'verify-resume',
        'verify-timeline-replay',
    ],
    chrome: [
        'verify-passive-watcher',
        'verify-watch-download',
        'verify-watch-empty',
        'verify-watch-multi',
        'verify-watcher-focus-scope',
        'verify-window-pool',
    ],
    net: ['verify-core', 'verify-pagination', 'verify-stepurls'],
    manual: [
        'verify-adspower-attach', // 需先在 AdsPower 里手动打开一个环境
        'verify-watch-live', // 需真实 AdsPower 环境 + 陪练页
        'verify-bank-integrate', // 需本机 xlsxIntgration 打包好的 exe 与样本
        'verify-request-intercept', // 需以应用方式启动 Electron
        'verify-timeline-record', // 需以应用方式启动 Electron
        'test-ai', // 需 AI 网关在跑
        'test-selector-fix', // 需 AI 网关在跑
    ],
    experiment: [
        'verify-download-no-trace',
        'verify-download-scope-precise',
        'verify-download-scoped',
        'verify-download-via-fetch',
        'verify-focus-real',
        'verify-focus-sanity',
        'verify-nodefaults',
        'verify-passive-topology',
        'verify-passive-topology2',
        'verify-passive-topology3',
    ],
};
const DEFAULT_GROUPS = ['unit', 'e2e', 'chrome'];
/** 单个自检的超时(毫秒);个别已知慢的单独放宽 */
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const TIMEOUT_MS = { 'verify-watch-empty': 8 * 60 * 1000 };

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const filterIdx = argv.indexOf('--filter');
const filter = filterIdx >= 0 ? argv[filterIdx + 1] || '' : '';
const groupArgs = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--filter');
const unknown = groupArgs.filter((g) => !GROUPS[g]);
if (unknown.length) {
    console.error(`未知分组:${unknown.join('、')}。可选:${Object.keys(GROUPS).join(' / ')}`);
    process.exit(2);
}
const groups = groupArgs.length ? groupArgs : DEFAULT_GROUPS;

// ---------- 登记检查:scripts/ 下的自检必须且只能归一组 ----------
const listed = Object.values(GROUPS).flat();
const onDisk = fs
    .readdirSync(scriptsDir)
    .filter((f) => /^(verify|test)-.+\.mjs$/.test(f))
    .map((f) => f.replace(/\.mjs$/, ''));
const unlisted = onDisk.filter((n) => !listed.includes(n));
const missing = listed.filter((n) => !onDisk.includes(n));
const dup = listed.filter((n, i) => listed.indexOf(n) !== i);

if (flag('--list')) {
    for (const [g, names] of Object.entries(GROUPS)) {
        console.log(`\n[${g}] ${names.length} 个${DEFAULT_GROUPS.includes(g) ? '(npm test 会跑)' : ''}`);
        for (const n of names) {
            console.log(`  ${n}`);
        }
    }
}
if (unlisted.length) {
    console.log(`\n⚠️ 以下自检还没登记到 run-tests.mjs 的任何分组,不会被跑:${unlisted.join('、')}`);
}
if (missing.length || dup.length) {
    console.error(`\n❌ 分组表有误:${missing.length ? `文件不存在 ${missing.join('、')};` : ''}${dup.length ? `重复登记 ${dup.join('、')}` : ''}`);
    process.exit(2);
}
if (flag('--list')) {
    process.exit(0);
}

// ---------- 构建 ----------
if (!flag('--no-build')) {
    console.log('构建中(npm run build)……');
    const b = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
        cwd: root,
        stdio: 'inherit',
        shell: process.platform === 'win32',
    });
    if (b.status !== 0) {
        console.error('❌ 构建失败,不再跑自检。');
        process.exit(1);
    }
}

// ---------- 逐个跑 ----------
fs.mkdirSync(resultsDir, { recursive: true });

function runOne(name) {
    return new Promise((resolve) => {
        const logFile = path.join(resultsDir, `${name}.log`);
        const log = fs.createWriteStream(logFile);
        const started = Date.now();
        const child = spawn(process.execPath, [path.join(scriptsDir, `${name}.mjs`)], {
            cwd: root,
            env: { ...process.env, MACRO_HEADLESS: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout.pipe(log, { end: false });
        child.stderr.pipe(log, { end: false });
        const limit = TIMEOUT_MS[name] ?? DEFAULT_TIMEOUT_MS;
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, limit);
        child.on('close', (code) => {
            clearTimeout(timer);
            log.end(() => {
                resolve({ name, ok: code === 0 && !timedOut, code, timedOut, ms: Date.now() - started, logFile });
            });
        });
    });
}

const fmt = (ms) => (ms >= 60000 ? `${(ms / 60000).toFixed(1)} 分` : `${(ms / 1000).toFixed(1)} 秒`);
const tail = (file, n) => fs.readFileSync(file, 'utf-8').trimEnd().split(/\r?\n/).slice(-n).join('\n');

const results = [];
const t0 = Date.now();
for (const g of groups) {
    const names = GROUPS[g].filter((n) => !filter || n.includes(filter));
    if (!names.length) {
        continue;
    }
    console.log(`\n[${g}] ${names.length} 个`);
    for (const name of names) {
        const r = await runOne(name);
        results.push({ ...r, group: g });
        const why = r.timedOut ? `(超时 ${fmt(TIMEOUT_MS[name] ?? DEFAULT_TIMEOUT_MS)} 被终止)` : r.ok ? '' : `(退出码 ${r.code})`;
        console.log(`  ${r.ok ? '✅' : '❌'} ${name}  ${fmt(r.ms)}${why}`);
        if (!r.ok) {
            console.log(tail(r.logFile, 15).replace(/^/gm, '      │ '));
        }
    }
}

const bad = results.filter((r) => !r.ok);
console.log(`\n共 ${results.length} 个,通过 ${results.length - bad.length},失败 ${bad.length},用时 ${fmt(Date.now() - t0)}。`);
console.log(`完整输出:${resultsDir}`);
if (bad.length) {
    console.log(`失败:${bad.map((r) => r.name).join('、')}`);
    process.exit(1);
}
process.exit(0);
