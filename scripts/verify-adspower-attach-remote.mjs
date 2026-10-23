// 「接管已打开的 AdsPower 环境」远程地址提前拦截自检(离线)。
// 背景:普通版 adspower 拿到调试端点后会判「接口在远程机 + 端点却是 127.0.0.1」并提前说清楚;
// 接管版 adspower-attach 是照抄来的,漏了这一步,用户填远程地址时只会看到一个看不懂的 ECONNREFUSED。
// 现两者共用 isRemoteLoopbackWs / remoteLoopbackMessage / readApiKey。
//
// 专用测试服务:本地起一个假的 AdsPower 接口。冒充「另一台机器」用文档保留网段 192.0.2.7
// (永远不是本机地址),发往它的请求由 fetch 桩转给本地假服务——全程不联网、不需要真 AdsPower。
//
// 用法:npm run build 后 node scripts/verify-adspower-attach-remote.mjs
import { createRequire } from 'node:module';
import http from 'node:http';
import os from 'node:os';

const require = createRequire(import.meta.url);
const { startExternalBrowser } = require('../dist/core/browser-providers/index.js');

const out = (s) => process.stdout.write(`${s}\n`);
console.log = () => {};
console.error = () => {};

let failed = 0;
function assert(cond, msg) {
    out(`  ${cond ? '✅' : '❌'} ${msg}`);
    if (!cond) {
        failed += 1;
    }
}
async function catchMsg(fn) {
    try {
        await fn();
        return null;
    } catch (e) {
        return String(e?.message ?? e);
    }
}

// ---------- 假 AdsPower 接口 ----------
const LOOPBACK_WS = 'ws://127.0.0.1:52396/devtools/browser/abc';
let wsToReturn = LOOPBACK_WS;
let hits = [];
const fake = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.startsWith('/api/v1/browser/active')) {
        res.end(JSON.stringify({ code: 0, data: { status: 'Active', ws: { puppeteer: wsToReturn } } }));
    } else if (req.url.startsWith('/api/v1/browser/local-active')) {
        res.end(JSON.stringify({ code: 0, data: { list: [{ user_id: 'k1', ws: { puppeteer: wsToReturn } }] } }));
    } else if (req.url.startsWith('/api/v1/browser/start')) {
        res.end(JSON.stringify({ code: 0, data: { ws: { puppeteer: wsToReturn } }, msg: 'success' }));
    } else {
        res.end(JSON.stringify({ code: 0, data: {} })); // stop 等
    }
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const fakeBase = `http://127.0.0.1:${fake.address().port}`;
out(`假 AdsPower 接口:${fakeBase}`);

// 任何 http://<主机>:50325 的请求都转给本地假服务(主机名照样参与「是不是本机」的判断)
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => realFetch(String(url).replace(/^http:\/\/[^/]+:50325/, fakeBase), init);

const REMOTE = 'http://192.0.2.7:50325';
const cfg = (o) => ({ provider: 'adspower-attach', endpoint: '', apiBase: '', profileId: '', apiKey: '', closeOnFinish: true, ...o });
const stopCalled = () => hits.some((u) => u.startsWith('/api/v1/browser/stop'));

out('\n接管版:远程地址 + 回环调试端点 → 提前拦下,且绝不关用户的环境');
{
    hits = [];
    const msg = await catchMsg(() => startExternalBrowser(cfg({ apiBase: REMOTE, profileId: 'k1' })));
    assert(msg !== null && msg.includes('无法接管'), '[指定环境编号] 提前拦下,说明「无法接管」');
    assert(msg?.includes(LOOPBACK_WS) && msg?.includes('那台机器自己'), '[指定环境编号] 说清根因:端点里的 127.0.0.1 指的是对方机器');
    assert(msg?.includes('没有对它做任何关闭操作'), '[指定环境编号] 写明没有关用户的环境');
    assert(!stopCalled(), '[指定环境编号] 确实没调关闭接口');
}
{
    hits = [];
    const msg = await catchMsg(() => startExternalBrowser(cfg({ apiBase: REMOTE })));
    assert(msg !== null && msg.includes('无法接管') && msg.includes('k1'), '[未填编号、自动挑唯一运行中的环境] 同样提前拦下');
    assert(!stopCalled(), '[未填编号] 没调关闭接口');
}

out('\n接管版:不该拦的照常接管(不误伤)');
{
    wsToReturn = 'ws://192.0.2.7:9222/devtools/browser/abc';
    const r = await startExternalBrowser(cfg({ apiBase: REMOTE, profileId: 'k1' }));
    assert(r.wsEndpoint === wsToReturn, '远程地址 + 端点也是远程地址(本机连得过去)→ 照常接管');
    wsToReturn = LOOPBACK_WS;
}
{
    const r = await startExternalBrowser(cfg({ apiBase: 'http://127.0.0.1:50325', profileId: 'k1' }));
    assert(r.wsEndpoint === LOOPBACK_WS, '本机地址 127.0.0.1 + 回环端点 → 照常接管');
}
{
    const lanIp = Object.values(os.networkInterfaces())
        .flat()
        .map((ni) => ni?.address)
        .find((ip) => ip && ip.includes('.') && !ip.startsWith('127.'));
    if (lanIp) {
        const r = await startExternalBrowser(cfg({ apiBase: `http://${lanIp}:50325`, profileId: 'k1' }));
        assert(r.wsEndpoint === LOOPBACK_WS, `本机局域网 IP(${lanIp})+ 回环端点 → 照常接管,不误判成远程`);
    } else {
        out('  ⊘ 本机没有非回环 IPv4,跳过局域网 IP 用例');
    }
}
{
    hits = [];
    const r = await startExternalBrowser(cfg({ apiBase: 'http://127.0.0.1:50325', profileId: 'k1' }));
    await r.stop();
    assert(!stopCalled(), '接管版的 stop() 仍是空操作(不关用户的浏览器)');
}

out('\n两个 provider 共用的部分');
{
    const a = await catchMsg(() => startExternalBrowser(cfg({ apiBase: REMOTE, profileId: 'k1', apiKey: '中文密钥' })));
    const b = await catchMsg(() =>
        startExternalBrowser(cfg({ provider: 'adspower', apiBase: REMOTE, profileId: 'k1', apiKey: '中文密钥' }))
    );
    assert(a !== null && a === b && a.includes('含有非法字符'), '密钥含非法字符:两边提示一字不差');
}
{
    hits = [];
    const msg = await catchMsg(() => startExternalBrowser(cfg({ provider: 'adspower', apiBase: REMOTE, profileId: 'k1' })));
    assert(
        msg?.startsWith(`环境 k1 已在远程机器(${REMOTE})上启动,但**无法接管**:`) && msg.includes('(该环境已自动关闭,未留残留。)'),
        '普通版提示与修改前逐字一致'
    );
    assert(stopCalled(), '普通版照旧把自己启动的环境关掉');
}

globalThis.fetch = realFetch;
fake.close();
if (failed > 0) {
    out(`\n❌ 未通过 ${failed} 项`);
    process.exit(1);
}
out('\n✅ 全部通过');
process.exit(0);
