// 阴性对照:验证「焦点测量方法」本身是否有效。
//
// 第三轮实测中 hasFocus 全程为 true(连 background:false 都没抢焦点),这种一致的全绿反而可疑——
// 若测量方法本身失灵,那些「未抢焦点」的结论就全是假阳性。
// 本脚本**故意**做几个理应抢走焦点的动作,看指标会不会真的翻成 false:
//   翻得动 → 测量有效,第三轮结论成立
//   翻不动 → 测量失灵,第三轮全部焦点结论作废,需换指标(如 Page.getLayoutMetrics / 系统前台窗口)
//
// 运行:node scripts/experiments/verify-focus-sanity.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const PORT = 39901;
const CDP_PORT = 39902;
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const HTML = [
    '<!doctype html><meta charset="utf-8"><title>PAGE_TITLE</title>',
    '<style>body{margin:0;font:16px sans-serif}</style>',
    '<input id="inp"><div id="log"></div>',
    '<script>',
    '  window.__blurs = 0; window.__focuses = 0; window.__vis = [];',
    '  window.addEventListener("blur", function(){ window.__blurs++; });',
    '  window.addEventListener("focus", function(){ window.__focuses++; });',
    '  document.addEventListener("visibilitychange", function(){ window.__vis.push(document.visibilityState); });',
    '</script>',
].join('\n');

const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(HTML.replace('PAGE_TITLE', req.url.slice(1) || 'user'));
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${PORT}`;

const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-focus-'));
const proc = spawn(
    CHROME,
    [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${udd}`, '--no-first-run', '--no-default-browser-check', `${BASE}/user`],
    { stdio: 'ignore' }
);
let ver = null;
for (let i = 0; i < 60; i++) {
    try {
        ver = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
        break;
    } catch {
        await new Promise((r) => setTimeout(r, 500));
    }
}
if (!ver) {
    console.error('Chrome 没起来');
    process.exit(1);
}
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
const ctx = browser.contexts()[0];
let userPage = null;
for (let i = 0; i < 40; i++) {
    userPage = ctx.pages().find((p) => p.url().includes('/user'));
    if (userPage) break;
    await new Promise((r) => setTimeout(r, 250));
}
if (!userPage) {
    console.error('没取到用户页');
    process.exit(1);
}

const probe = () =>
    userPage.evaluate(() => ({
        hasFocus: document.hasFocus(),
        visible: document.visibilityState,
        blurs: window.__blurs,
        focuses: window.__focuses,
        visLog: window.__vis.join(','),
    }));

const ws = new WebSocket(ver.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
});
let id = 0;
const pend = new Map();
ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pend.has(m.id)) {
        const { res, rej } = pend.get(m.id);
        pend.delete(m.id);
        if (m.error) rej(new Error(JSON.stringify(m.error)));
        else res(m.result);
    }
});
const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
        const i = ++id;
        pend.set(i, { res, rej });
        ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
        setTimeout(() => {
            if (pend.has(i)) {
                pend.delete(i);
                rej(new Error(`${method} 超时`));
            }
        }, 10000);
    });

await userPage.bringToFront();
await userPage.evaluate(() => document.getElementById('inp').focus());
await userPage.waitForTimeout(800);
const base = await probe();
console.log(`\n[基线] hasFocus=${base.hasFocus} visible=${base.visible} blur次数=${base.blurs}`);

const trials = [];
async function trial(name, fn) {
    await userPage.bringToFront().catch(() => {});
    await userPage.waitForTimeout(700);
    const b = await probe();
    await fn();
    await userPage.waitForTimeout(1500);
    const a = await probe();
    const moved = a.hasFocus !== b.hasFocus || a.blurs !== b.blurs || a.visible !== b.visible;
    trials.push({ name, moved, b, a });
    console.log(
        `\n[${name}]\n  before hasFocus=${b.hasFocus} visible=${b.visible} blurs=${b.blurs}` +
            `\n  after  hasFocus=${a.hasFocus} visible=${a.visible} blurs=${a.blurs}` +
            `\n  => 指标${moved ? '有反应 ✔' : '毫无反应 ✘'}`
    );
}

// 阴性对照 1:Playwright 明确把另一个页提到前台(这是公认会抢焦点的动作)
const other = await ctx.newPage();
await other.goto(`${BASE}/other`);
await trial('对照1: other.bringToFront()', async () => {
    await other.bringToFront();
});

// 阴性对照 2:CDP Target.activateTarget 激活另一个 target
const otherTargetId = await (async () => {
    const t = await send('Target.getTargets');
    const hit = t.targetInfos.find((x) => x.type === 'page' && x.url.includes('/other'));
    return hit ? hit.targetId : '';
})();
if (otherTargetId) {
    await trial('对照2: Target.activateTarget(other)', async () => {
        await send('Target.activateTarget', { targetId: otherTargetId });
    });
}

// 阴性对照 3:在页面内直接调 window.blur / 让 input 失焦
await trial('对照3: 页面内 document.activeElement.blur()', async () => {
    await userPage.evaluate(() => document.getElementById('inp').blur());
});

// 阴性对照 4:新开前台窗口(background:false)——第三轮说它「没抢焦点」,这里复核
await trial('对照4: createTarget(newWindow, background:false)', async () => {
    await send('Target.createTarget', { url: `${BASE}/fg`, newWindow: true, background: false });
});

console.log('\n────────── 结论 ──────────');
const anyMoved = trials.some((t) => t.moved);
for (const t of trials) {
    console.log(`${t.moved ? '[有反应]' : '[无反应]'} ${t.name}`);
}
console.log(
    anyMoved
        ? '\n✔ 焦点指标能被真实抢焦点动作打翻 → 测量方法有效,第三轮的「未抢焦点」结论站得住。'
        : '\n✘ 连公认会抢焦点的动作都测不出变化 → 测量方法失灵,第三轮全部焦点结论作废。'
);

ws.close();
await browser.close().catch(() => {});
try {
    proc.kill();
} catch {
    /* ignore */
}
server.close();
setTimeout(() => process.exit(0), 500);
