// 旁路监听拓扑实测(第三轮:换成**系统真实 Chrome**,复现 AdsPower 的等价场景)。
//
// 为什么必须重测:第二轮用 Playwright 自己 launch 的 Chromium 冒充「用户的浏览器」,
// 结果 Target.createTarget({newWindow:false}) 直接报 "Failed to open new tab - no browser is open"
// ——Playwright 启动的实例没有标准 browser window 对象,窗口层面与真实浏览器**不等价**。
// AdsPower 启动的是带窗口的真实 Chromium,再由我们 connectOverCDP 接管,与本脚本的做法一致。
//
//   X1 background:true  + newWindow:true  是否抢用户焦点
//   X2 background:false + newWindow:true  对照(证明 background 参数是否真的有用)
//   X3 newWindow:false(同窗口开 tab)在真实浏览器下的行为
//   X4 【决定落地】裸 CDP 开的窗口,Playwright connectOverCDP 侧能否认领成 Page 并操作
//   X5 【完整场景】用户从没打开过目标页:工具开窗 → 翻 3 页 → 提取,用户页零变化
//   X6 Playwright context.newPage() 在真实浏览器下会不会抢焦点
//   X7 工具窗口被关时监听侧能否感知
//
// 运行:node scripts/experiments/verify-passive-topology3.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const PORT = 39891;
const CDP_PORT = 39892;
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
let ok = 0;
let fail = 0;
const results = [];

function check(name, pass, detail) {
    results.push({ name, pass, detail });
    if (pass) {
        ok++;
        console.log(`  [通过] ${name}${detail ? ' — ' + detail : ''}`);
    } else {
        fail++;
        console.log(`  [失败] ${name}${detail ? ' — ' + detail : ''}`);
    }
}
function note(name, detail) {
    results.push({ name, pass: null, detail });
    console.log(`  [记录] ${name} — ${detail}`);
}

// ── 测试站 ────────────────────────────────────────────────────────────
const apiHits = [];
const USER_HTML = [
    '<!doctype html><meta charset="utf-8"><title>用户正在看的页</title>',
    '<style>body{margin:0}#pad{height:5000px;background:linear-gradient(#fff,#ccc)}</style>',
    '<input id="inp" value="">',
    '<div id="mark">original</div>',
    '<div id="pad"></div>',
].join('\n');

function listHtml(page) {
    const n = Number(page) || 1;
    const rows = [0, 1, 2].map((i) => `<li class="row" data-id="${n}-${i}">第${n}页-第${i + 1}条</li>`).join('');
    const next = n < 3 ? `<a id="next" href="/list?page=${n + 1}">下一页</a>` : '<span id="end">末页</span>';
    return `<!doctype html><meta charset="utf-8"><title>目标列表 第${n}页</title><ul id="list">${rows}</ul>${next}`;
}

const server = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (u.pathname === '/list') {
        apiHits.push({ page: u.searchParams.get('page') || '1', cookie: req.headers.cookie || '' });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(listHtml(u.searchParams.get('page') || '1'));
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'sid=abc123; Path=/' });
    res.end(USER_HTML);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${PORT}`;

// ── 起「用户的真实 Chrome」(独立 user-data-dir,绝不碰用户真实 profile) ──
const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-watch-'));
console.log(`[环境] 系统 Chrome + 独立 profile: ${udd}`);
const chromeProc = spawn(
    CHROME,
    [
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${udd}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=Translate',
        BASE,
    ],
    { detached: false, stdio: 'ignore' }
);

// 等调试口起来
let verInfo = null;
for (let i = 0; i < 60; i++) {
    try {
        verInfo = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
        break;
    } catch {
        await new Promise((r) => setTimeout(r, 500));
    }
}
if (!verInfo) {
    console.error('Chrome 调试口没起来,放弃');
    process.exit(1);
}
console.log(`[环境] ${verInfo.Browser} 已就绪`);

// ── Playwright 接管(等价于现有 external 路径) ────────────────────────
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
const ctx = browser.contexts()[0];
let userPage = null;
for (let i = 0; i < 40; i++) {
    userPage = ctx.pages().find((p) => p.url().startsWith(BASE));
    if (userPage) break;
    await new Promise((r) => setTimeout(r, 250));
}
check('connectOverCDP 接管真实 Chrome 并取到用户页', !!userPage, userPage ? userPage.url() : '(没找到)');
if (!userPage) process.exit(1);

await userPage.evaluate(() => {
    document.getElementById('inp').focus();
    document.getElementById('inp').value = '用户写到一半的内容';
    window.scrollTo(0, 1500);
});
for (let i = 0; i < 20; i++) {
    const y = await userPage.evaluate(() => Math.round(window.scrollY));
    if (y > 1000) break;
    await userPage.waitForTimeout(100);
}
const snapshot = () =>
    userPage.evaluate(() => ({
        scrollY: Math.round(window.scrollY),
        active: document.activeElement ? document.activeElement.id : '',
        value: document.getElementById('inp').value,
        hasFocus: document.hasFocus(),
        visible: document.visibilityState,
        mark: document.getElementById('mark').textContent,
    }));
const before = await snapshot();
check('基线滚动位置非零(防空测)', before.scrollY > 1000, `scrollY=${before.scrollY}`);
console.log(
    `  [基线] scrollY=${before.scrollY} 焦点=${before.active} 输入="${before.value}" ` +
        `窗口焦点=${before.hasFocus} 可见性=${before.visible}`
);

// ── 裸 CDP ────────────────────────────────────────────────────────────
const ws = new WebSocket(verInfo.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
});
let msgId = 0;
const pending = new Map();
const evts = [];
ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) rej(new Error(JSON.stringify(m.error)));
        else res(m.result);
    } else if (m.method) {
        evts.push(m);
    }
});
function send(method, params = {}, sessionId) {
    const id = ++msgId;
    return new Promise((res, rej) => {
        pending.set(id, { res, rej });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        setTimeout(() => {
            if (pending.has(id)) {
                pending.delete(id);
                rej(new Error(`${method} 超时`));
            }
        }, 15000);
    });
}
const tgs = await send('Target.getTargets');
check('裸 WS 与 Playwright 并存,能列 target', tgs.targetInfos.length > 0, `${tgs.targetInfos.length} 个`);

async function focusUser() {
    await userPage.bringToFront().catch(() => {});
    await userPage.evaluate(() => document.getElementById('inp').focus()).catch(() => {});
    await userPage.waitForTimeout(500);
}

console.log('\n【X1】newWindow:true + background:true');
await focusUser();
const f0 = (await snapshot()).hasFocus;
let t1 = null;
try {
    t1 = await send('Target.createTarget', { url: 'about:blank', newWindow: true, background: true });
} catch (e) {
    note('createTarget(newWindow,background) 抛错', e.message);
}
await userPage.waitForTimeout(1500);
const s1 = await snapshot();
if (t1) {
    check('用户窗口焦点未被抢', s1.hasFocus === f0 && s1.hasFocus === true, `${f0} → ${s1.hasFocus}`);
    check('用户页可见性未变', s1.visible === before.visible, `${before.visible} → ${s1.visible}`);
    await send('Target.closeTarget', { targetId: t1.targetId }).catch(() => {});
}

console.log('\n【X2】对照:newWindow:true + background:false');
await focusUser();
const f2 = (await snapshot()).hasFocus;
let t2 = null;
try {
    t2 = await send('Target.createTarget', { url: 'about:blank', newWindow: true, background: false });
} catch (e) {
    note('createTarget(background:false) 抛错', e.message);
}
await userPage.waitForTimeout(1500);
const s2 = await snapshot();
if (t2) {
    note(
        '对照结果(background:false)',
        `用户窗口焦点 ${f2} → ${s2.hasFocus}` + (s2.hasFocus ? '  未抢' : '  抢了焦点 ← 说明 background:true 是必要参数')
    );
    await send('Target.closeTarget', { targetId: t2.targetId }).catch(() => {});
}

console.log('\n【X3】newWindow:false(在用户同一窗口开 tab)——第二轮在此报错');
await focusUser();
const f3 = (await snapshot()).hasFocus;
let t3 = null;
let x3err = '';
try {
    t3 = await send('Target.createTarget', { url: 'about:blank', newWindow: false, background: true });
} catch (e) {
    x3err = e.message;
}
check('真实浏览器下同窗口开 tab 不再报错', !!t3, t3 ? t3.targetId : x3err);
if (t3) {
    await userPage.waitForTimeout(1200);
    const s3 = await snapshot();
    note('同窗口开 tab 的影响', `用户 tab 焦点 ${f3} → ${s3.hasFocus} / 可见性 ${s3.visible}`);
    await send('Target.closeTarget', { targetId: t3.targetId }).catch(() => {});
}

console.log('\n【X4】决定落地:裸 CDP 开的独立窗口,Playwright 能否认领');
await focusUser();
const fBefore = await snapshot();
const toolT = await send('Target.createTarget', {
    url: `${BASE}/list?page=1`,
    newWindow: true,
    background: true,
});
let toolPage = null;
for (let i = 0; i < 40; i++) {
    await userPage.waitForTimeout(250);
    toolPage = ctx.pages().find((p) => p.url().includes('/list'));
    if (toolPage) break;
}
check('Playwright 认领到裸 CDP 开的窗口', !!toolPage, toolPage ? toolPage.url() : '(未认领)');
if (toolPage) {
    const title = await toolPage.title().catch((e) => `(异常 ${e.message})`);
    check('能读该页 title', String(title).includes('目标列表'), String(title));
    const rows = await toolPage.$$eval('#list .row', (els) => els.map((e) => e.textContent)).catch(() => []);
    check('能在该页做提取', rows.length === 3, `${rows.length} 行`);
}

console.log('\n【X5】完整场景:工具翻 3 页提取,用户页零变化');
const collected = [];
if (toolPage) {
    for (let p = 1; p <= 3; p++) {
        const rows = await toolPage.$$eval('#list .row', (els) => els.map((e) => e.textContent)).catch(() => []);
        collected.push(...rows);
        const nx = await toolPage.$('#next');
        if (!nx) break;
        await Promise.all([toolPage.waitForLoadState('load'), toolPage.click('#next')]).catch(() => {});
        await toolPage.waitForTimeout(400);
    }
}
check('工具窗口采满 9 行', collected.length === 9, `${collected.length} 行: ${collected.slice(0, 3).join('/')}...`);
const afterAll = await snapshot();
check('用户页滚动未变', afterAll.scrollY === fBefore.scrollY, `${fBefore.scrollY} → ${afterAll.scrollY}`);
check('用户页焦点元素未变', afterAll.active === fBefore.active, `${fBefore.active} → ${afterAll.active}`);
check('用户页输入内容未变', afterAll.value === fBefore.value, `"${afterAll.value}"`);
check('用户页 DOM 未变', afterAll.mark === fBefore.mark);
check('【关键】翻页点击期间用户窗口未失焦', afterAll.hasFocus === true, `${fBefore.hasFocus} → ${afterAll.hasFocus}`);
check(
    '工具窗口请求带了共享 cookie',
    apiHits.length >= 3 && apiHits.every((h) => h.cookie.includes('sid=abc123')),
    `${apiHits.length} 次请求, cookie="${apiHits[0] ? apiHits[0].cookie : ''}"`
);

console.log('\n【X6】Playwright context.newPage() 在真实浏览器下是否抢焦点');
await focusUser();
const f6 = (await snapshot()).hasFocus;
const pwNew = await ctx.newPage();
await pwNew.goto(`${BASE}/list?page=1`).catch(() => {});
await userPage.waitForTimeout(1200);
const s6 = await snapshot();
note(
    'context.newPage() 的影响',
    `用户窗口焦点 ${f6} → ${s6.hasFocus}` + (s6.hasFocus ? '  未抢' : '  抢了焦点 ← 现有 runner 不能直接用')
);
await pwNew.close().catch(() => {});

console.log('\n【X7】工具窗口关闭时监听侧能否感知');
await send('Target.setDiscoverTargets', { discover: true });
const n0 = evts.length;
await send('Target.closeTarget', { targetId: toolT.targetId }).catch(() => {});
await userPage.waitForTimeout(1200);
const kinds = [...new Set(evts.slice(n0).map((e) => e.method))];
check('收到 targetDestroyed / detached', kinds.some((k) => /targetDestroyed|detachedFromTarget/.test(k)), kinds.join(', ') || '(无)');

console.log('\n────────── 汇总 ──────────');
for (const r of results) {
    const tag = r.pass === null ? '[记录]' : r.pass ? '[通过]' : '[失败]';
    console.log(`${tag} ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
}
console.log(`\n通过 ${ok} / 失败 ${fail}`);

ws.close();
await browser.close().catch(() => {});
try {
    chromeProc.kill();
} catch {
    /* ignore */
}
server.close();
setTimeout(() => process.exit(fail > 0 ? 1 : 0), 800);
