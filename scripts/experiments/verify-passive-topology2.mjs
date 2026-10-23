// 旁路监听拓扑实测(第二轮:修掉上一轮的空测 + 补对照组 + 验证真正决定落地的那条)。
//
//   W0 修上一轮假阳性:滚动位置必须真的滚起来,否则「未变」毫无意义
//   W1 对照组:background:false 会不会抢焦点(证明 background:true 是必要的,而非顺手写的)
//   W2 对照组:newWindow:false(同窗口开 tab)会不会让用户那个 tab 失焦
//   W3 【决定落地】裸 CDP 开的独立窗口,Playwright connectOverCDP 侧能否认领成 Page 并正常操作
//   W4 【完整场景】用户从没打开过目标页:工具自己开窗 → 导航 → 翻页 → 提取,全程用户页零变化
//   W5 工具窗口被用户手动关掉时,监听侧能否感知(决定容错设计)
//
// 运行:node scripts/experiments/verify-passive-topology2.mjs
import http from 'node:http';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const PORT = 39881;
const CDP_PORT = 39882;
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

// ── 测试站 ────────────────────────────────────────────────────────────
const apiHits = [];
const USER_HTML = [
    '<!doctype html><meta charset="utf-8"><title>用户正在看的页</title>',
    '<style>body{margin:0}#pad{height:5000px;background:linear-gradient(#fff,#ccc)}</style>',
    '<input id="inp" value="">',
    '<div id="mark">original</div>',
    '<div id="pad"></div>',
].join('\n');

// 目标页:一个分页列表,用户从没打开过
function listHtml(page) {
    const n = Number(page) || 1;
    const rows = [0, 1, 2]
        .map((i) => `<li class="row" data-id="${n}-${i}">第${n}页-第${i + 1}条</li>`)
        .join('');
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

// ── 用户的浏览器 ──────────────────────────────────────────────────────
const browser = await chromium.launch({ headless: false, args: [`--remote-debugging-port=${CDP_PORT}`] });
const ctx = browser.contexts()[0] ?? (await browser.newContext());
const userPage = await ctx.newPage();
await userPage.goto(BASE, { waitUntil: 'load' });

console.log('\n【W0】先把用户页真正推进「可观测状态」(修上一轮的空测)');
await userPage.evaluate(() => {
    document.getElementById('inp').focus();
    document.getElementById('inp').value = '用户写到一半的内容';
    window.scrollTo(0, 1500);
});
// 滚动是异步的,轮询等它真的落位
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
        mark: document.getElementById('mark').textContent,
    }));
const before = await snapshot();
check(
    '基线滚动位置确实非零(否则后续「未变」全是空测)',
    before.scrollY > 1000,
    `scrollY=${before.scrollY}`
);
console.log(
    `  [基线] scrollY=${before.scrollY} 焦点=${before.active} 输入框="${before.value}" 窗口焦点=${before.hasFocus}`
);

// ── 裸 CDP ────────────────────────────────────────────────────────────
const verInfo = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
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

console.log('\n【W1】对照组:background:false 的独立窗口会不会抢焦点');
const t1 = await send('Target.createTarget', { url: 'about:blank', newWindow: true, background: false });
await userPage.waitForTimeout(1200);
const afterFg = await snapshot();
console.log(
    `  background:false → 用户窗口焦点 ${before.hasFocus} → ${afterFg.hasFocus}` +
        (afterFg.hasFocus ? '(未抢)' : '(抢了焦点)')
);
check('对照组已记录(结论看上一行,不预设成败)', true, `hasFocus=${afterFg.hasFocus}`);
await send('Target.closeTarget', { targetId: t1.targetId });
await userPage.waitForTimeout(600);
// 把焦点还给用户窗口,保证后续测量有意义
await userPage.bringToFront();
await userPage.evaluate(() => document.getElementById('inp').focus());
await userPage.waitForTimeout(400);

console.log('\n【W2】对照组:newWindow:false(在用户同一个窗口里开 tab)');
const beforeTab = await snapshot();
const t2 = await send('Target.createTarget', { url: 'about:blank', newWindow: false, background: true });
await userPage.waitForTimeout(1000);
const afterTab = await snapshot();
console.log(
    `  同窗口开 tab(background:true) → 用户 tab 焦点 ${beforeTab.hasFocus} → ${afterTab.hasFocus}`
);
check('同窗口开 tab 后用户 tab 未失焦', afterTab.hasFocus === beforeTab.hasFocus, `${beforeTab.hasFocus} → ${afterTab.hasFocus}`);
await send('Target.closeTarget', { targetId: t2.targetId });
await userPage.waitForTimeout(400);

console.log('\n【W3】决定落地:裸 CDP 开的独立窗口,Playwright 能否认领成 Page');
await userPage.bringToFront();
await userPage.evaluate(() => document.getElementById('inp').focus());
const pagesBefore = ctx.pages().length;
const toolTarget = await send('Target.createTarget', {
    url: `${BASE}/list?page=1`,
    newWindow: true,
    background: true,
});
// 等 Playwright 侧感知到新页
let toolPage = null;
for (let i = 0; i < 30; i++) {
    await userPage.waitForTimeout(200);
    toolPage = ctx.pages().find((p) => p.url().includes('/list'));
    if (toolPage) break;
}
check('Playwright 侧看到了裸 CDP 开的窗口', !!toolPage, `pages ${pagesBefore} → ${ctx.pages().length}`);
if (toolPage) {
    const title = await toolPage.title().catch((e) => `(异常 ${e.message})`);
    check('Playwright 能读取该页(title)', String(title).includes('目标列表'), String(title));
    const rows = await toolPage.$$eval('#list .row', (els) => els.map((e) => e.textContent)).catch(() => []);
    check('Playwright 能在该页做提取', rows.length === 3, `采到 ${rows.length} 行: ${rows.join(' / ')}`);
}

console.log('\n【W4】完整场景:工具自己翻 3 页并提取,全程用户页零变化');
const collected = [];
if (toolPage) {
    for (let p = 1; p <= 3; p++) {
        const rows = await toolPage.$$eval('#list .row', (els) => els.map((e) => e.textContent)).catch(() => []);
        collected.push(...rows);
        const hasNext = await toolPage.$('#next');
        if (!hasNext) break;
        await Promise.all([
            toolPage.waitForLoadState('load'),
            toolPage.click('#next'),
        ]).catch(() => {});
        await toolPage.waitForTimeout(300);
    }
}
check('工具窗口翻满 3 页共采到 9 行', collected.length === 9, `${collected.length} 行`);
const afterAll = await snapshot();
check('用户页滚动位置未变', afterAll.scrollY === before.scrollY, `${before.scrollY} → ${afterAll.scrollY}`);
check('用户页焦点元素未变', afterAll.active === before.active, `${before.active} → ${afterAll.active}`);
check('用户页输入框内容未变', afterAll.value === before.value, `"${afterAll.value}"`);
check('用户页 DOM 未被改动', afterAll.mark === before.mark);
console.log(
    `  用户窗口焦点: ${before.hasFocus} → ${afterAll.hasFocus}` +
        (afterAll.hasFocus === before.hasFocus ? '(未变)' : '(变了,注意这是翻页点击导致)')
);
check(
    '【关键】翻页点击期间用户窗口未被抢焦点',
    afterAll.hasFocus === before.hasFocus,
    `${before.hasFocus} → ${afterAll.hasFocus}`
);
check('工具窗口的请求带了共享 cookie', apiHits.length > 0 && apiHits.every((h) => h.cookie.includes('sid=abc123')),
    `${apiHits.length} 次请求, 首次 cookie="${apiHits[0] ? apiHits[0].cookie : ''}"`);

console.log('\n【W5】工具窗口被关掉时,监听侧能否感知');
await send('Target.setDiscoverTargets', { discover: true });
const evtCountBefore = evts.length;
if (toolPage) {
    await toolPage.close().catch(() => {});
}
await userPage.waitForTimeout(1000);
const destroyed = evts
    .slice(evtCountBefore)
    .some((e) => e.method === 'Target.targetDestroyed' || e.method === 'Target.detachedFromTarget');
check('收到 targetDestroyed/detached 事件', destroyed,
    evts.slice(evtCountBefore).map((e) => e.method).join(', ') || '(无事件)');

console.log('\n────────── 汇总 ──────────');
for (const r of results) {
    console.log(`${r.pass ? '[通过]' : '[失败]'} ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
}
console.log(`\n通过 ${ok} / 失败 ${fail}`);

ws.close();
await browser.close();
server.close();
process.exit(fail > 0 ? 1 : 0);
