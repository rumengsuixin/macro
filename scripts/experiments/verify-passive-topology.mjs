// 旁路监听拓扑可行性实测(离线,自起 headed Chromium 冒充「用户的浏览器」)。
//
// 验证的不是本项目已有功能,而是**新方案的地基假设**——每条都是「不实测就只能猜」的:
//   V1 CDP 多客户端并存:Playwright 已接管的同时,裸 WS 能否再连同一 browser 端点并独立工作
//   V2 Target.createTarget({newWindow}) 能否开出属于工具的独立窗口
//   V3 开窗/导航/抓数据时,用户那个 tab 的焦点 / 滚动位置 / DOM 是否被动过
//   V4 后台窗口里的 fetch 是否被 Chrome 节流(决定「用户看不见的窗口」能不能干活)
//   V5 createIsolatedWorld 里的 fetch:带不带 cookie、能否绕开页面对 window.fetch 的 hook
//   V6 Playwright 自己的 context.newPage() 会不会抢用户焦点(决定能否直接复用现有 runner)
//
// 运行:node scripts/experiments/verify-passive-topology.mjs
import http from 'node:http';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const PORT = 39871;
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

// ── 测试站:发 cookie、并记录「谁请求过 /api/data」 ──────────────────
const seen = [];
const PAGE_HTML = [
    '<!doctype html><meta charset="utf-8"><title>用户的页面</title>',
    '<style>body{height:4000px}</style>',
    '<input id="inp" value="user typing">',
    '<div id="mark">original</div>',
    '<script>',
    '  window.__hooked = [];',
    '  const _f = window.fetch;',
    '  window.fetch = function () { window.__hooked.push(String(arguments[0])); return _f.apply(this, arguments); };',
    '</script>',
].join('\n');

const server = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (u.pathname === '/api/data') {
        seen.push({ cookie: req.headers.cookie || '', page: u.searchParams.get('page') || '', at: Date.now() });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ page: u.searchParams.get('page') || '1', rows: [1, 2, 3] }));
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'sid=abc123; Path=/' });
    res.end(PAGE_HTML);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${PORT}`;

// ── 起「用户的浏览器」(headed + 调试口),扮演指纹浏览器的角色 ─────────
const CDP_PORT = 39872;
const browser = await chromium.launch({
    headless: false,
    args: [`--remote-debugging-port=${CDP_PORT}`],
});
const ctx = browser.contexts()[0] ?? (await browser.newContext());
const userPage = await ctx.newPage();
await userPage.goto(BASE);
await userPage.evaluate(() => {
    window.scrollTo(0, 1234);
    document.getElementById('inp').focus();
});
await userPage.waitForTimeout(400);

const snapshot = () =>
    userPage.evaluate(() => ({
        scrollY: Math.round(window.scrollY),
        active: document.activeElement ? document.activeElement.id : '',
        hasFocus: document.hasFocus(),
        mark: document.getElementById('mark').textContent,
        hooked: window.__hooked.length,
    }));

const before = await snapshot();
console.log(
    `\n[基线] 用户页面: scrollY=${before.scrollY} 焦点元素=${before.active} 窗口有焦点=${before.hasFocus}`
);

// ── 裸 CDP 客户端(旁路监听者) ────────────────────────────────────────
const verInfo = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
const ws = new WebSocket(verInfo.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
});
let msgId = 0;
const pending = new Map();
ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) {
            rej(new Error(JSON.stringify(m.error)));
        } else {
            res(m.result);
        }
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

console.log('\n【V1】CDP 多客户端并存(Playwright 接管中 + 裸 WS 另连)');
const targets = await send('Target.getTargets');
check(
    '裸 WS 能连上并列出 target',
    Array.isArray(targets.targetInfos) && targets.targetInfos.length > 0,
    `${targets.targetInfos.length} 个 target`
);
const pwStillOk = await userPage
    .evaluate(() => 1 + 1)
    .then((v) => v === 2)
    .catch(() => false);
check('Playwright 侧不受影响,仍可操作', pwStillOk);

console.log('\n【V2】Target.createTarget({newWindow:true}) 开工具自己的窗口');
let created = null;
let v2err = '';
try {
    created = await send('Target.createTarget', {
        url: `${BASE}/?tool=1`,
        newWindow: true,
        background: true,
    });
} catch (e) {
    v2err = e.message;
}
check('createTarget 成功返回 targetId', !!(created && created.targetId), (created && created.targetId) || v2err);

console.log('\n【V3】开窗后,用户那个 tab 有没有被动过');
await userPage.waitForTimeout(1000);
const after = await snapshot();
check('用户页面滚动位置未变', after.scrollY === before.scrollY, `${before.scrollY} → ${after.scrollY}`);
check('用户页面焦点元素未变', after.active === before.active, `${before.active} → ${after.active}`);
check('用户页面 DOM 未被改动', after.mark === before.mark);
check(
    '【关键】用户窗口仍持有焦点',
    after.hasFocus === before.hasFocus,
    `开窗前 ${before.hasFocus} → 开窗后 ${after.hasFocus}` + (after.hasFocus ? '' : '  <== 焦点被抢走')
);

console.log('\n【V4】后台窗口里的 fetch 是否被节流');
let toolSession = '';
if (created && created.targetId) {
    const att = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
    toolSession = att.sessionId;
    await send('Runtime.enable', {}, toolSession);
    const t0 = Date.now();
    let got = '';
    try {
        const r = await send(
            'Runtime.evaluate',
            {
                expression: `fetch('${BASE}/api/data?page=99').then(function(r){return r.json()}).then(function(j){return JSON.stringify(j)})`,
                awaitPromise: true,
                returnByValue: true,
            },
            toolSession
        );
        got = String((r && r.result && r.result.value) || '');
    } catch (e) {
        got = `(异常 ${e.message})`;
    }
    const dt = Date.now() - t0;
    check('后台窗口能发出 fetch 并拿到响应', got.includes('"page":"99"'), `耗时 ${dt}ms ${got.slice(0, 50)}`);
    check('后台 fetch 未被明显节流(<3s)', dt < 3000, `${dt}ms`);
    const last = seen[seen.length - 1];
    check('后台窗口的请求带上了 cookie', !!last && last.cookie.includes('sid=abc123'), (last && last.cookie) || '(无)');
}

console.log('\n【V5】createIsolatedWorld:带 cookie? 绕开页面 hook?');
const userTarget = targets.targetInfos.find(
    (t) => t.type === 'page' && t.url.startsWith(BASE) && !t.url.includes('tool=1')
);
if (userTarget) {
    const att2 = await send('Target.attachToTarget', { targetId: userTarget.targetId, flatten: true });
    const s2 = att2.sessionId;
    await send('Page.enable', {}, s2);
    const tree = await send('Page.getFrameTree', {}, s2);
    const frameId = tree.frameTree.frame.id;
    const iso = await send(
        'Page.createIsolatedWorld',
        { frameId, worldName: 'macro-watcher', grantUniveralAccess: false },
        s2
    );
    const hookedBefore = (await snapshot()).hooked;
    let got2 = '';
    try {
        const r2 = await send(
            'Runtime.evaluate',
            {
                expression: `fetch('${BASE}/api/data?page=iso').then(function(r){return r.json()}).then(function(j){return JSON.stringify(j)})`,
                awaitPromise: true,
                returnByValue: true,
                contextId: iso.executionContextId,
            },
            s2
        );
        got2 = String((r2 && r2.result && r2.result.value) || '');
    } catch (e) {
        got2 = `(异常 ${e.message})`;
    }
    check('隔离世界里 fetch 成功', got2.includes('"page":"iso"'), got2.slice(0, 60));
    const lastIso = seen[seen.length - 1];
    check(
        '隔离世界的 fetch 带上了 cookie',
        !!lastIso && lastIso.cookie.includes('sid=abc123'),
        (lastIso && lastIso.cookie) || '(无)'
    );
    const after2 = await snapshot();
    check(
        '【关键】隔离世界绕开了页面对 window.fetch 的 hook',
        after2.hooked === hookedBefore,
        `页面 hook 计数 ${hookedBefore} → ${after2.hooked}` + (after2.hooked > hookedBefore ? '  <== 被页面看见了' : '')
    );
    check(
        '隔离世界发请求后,用户页面仍未被动',
        after2.scrollY === before.scrollY && after2.active === before.active
    );
}

console.log('\n【V6】Playwright context.newPage() 会不会抢用户焦点');
const focusBefore = (await snapshot()).hasFocus;
const pwNew = await ctx.newPage();
await pwNew.goto(`${BASE}/?pw=1`);
await userPage.waitForTimeout(600);
const focusAfter = (await snapshot()).hasFocus;
check(
    'newPage 后用户窗口焦点情况',
    focusAfter === focusBefore,
    `${focusBefore} → ${focusAfter}` + (focusAfter ? '' : '  <== 抢了焦点')
);

console.log('\n────────── 汇总 ──────────');
for (const r of results) {
    console.log(`${r.pass ? '[通过]' : '[失败]'} ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
}
console.log(`\n通过 ${ok} / 失败 ${fail}`);

ws.close();
await browser.close();
server.close();
process.exit(0);
