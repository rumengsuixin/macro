// 「共享 context 下,不碰浏览器下载行为也能拿到文件字节」实测。
//
// 前情:verify-download-scope-precise 钉死了隔离单元是 **browser context 而非 target** ——
//   · 共享 context(有用户登录态)→ 下载行为必然 browser 全局,改它就会把用户自己的下载带偏
//   · 独立 context(下载隔离干净)→ 没有用户登录态,监听场景用不了
// 于是「既要用户登录态、又要拿到工具窗口下的文件」只剩一条路:绕开浏览器下载栈,
// 在 CDP Fetch 域的**响应阶段**直接取字节。项目里 record.saveBodies 已经是这套机制,
// 且 Fetch 是挂在 per-target session 上的 —— 天然只作用于我们自己的窗口。
//
// 待验三件事:
//   ① Fetch 能不能拦到 content-disposition: attachment 这类**下载响应**(下载走的是浏览器另一条通路,
//      未必经过 Fetch;这是本实验真正的风险点)
//   ② 拿到的字节是否与原文件逐字节一致(不截断)
//   ③ 全程用户页的下载行为是否**分毫未动**(仍落浏览器默认目录、保留原文件名)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39961;
const CDP_PORT = 39962;

// 故意做一个「大且含二进制」的文件,顺带验不截断
const FILE_BYTES = Buffer.concat([
    Buffer.from('MACRO-DOWNLOAD-PROBE\n', 'utf-8'),
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)), // 0x00~0xFF 全字节
    Buffer.from('中文内容-'.repeat(2000), 'utf-8'),
]);

const server = http.createServer((req, res) => {
    if (req.url.startsWith('/file')) {
        const tag = req.url.includes('tool') ? 'TOOLFILE' : 'USERFILE';
        res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="' + tag + '.bin"',
            'content-length': String(FILE_BYTES.length),
        });
        res.end(FILE_BYTES);
        return;
    }
    const who = req.url.includes('tool') ? 'tool' : 'user';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
        '<!doctype html><meta charset="utf-8"><title>' + who + '</title>' +
            '<a id="dl" href="/file?' + who + '" download>下载</a>'
    );
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + PORT;

const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const udd = mk('macro-fx-');
const userDir = mk('macro-userdl-');
const outDir = mk('macro-fetched-');

const proc = spawn(
    CHROME,
    [
        '--remote-debugging-port=' + CDP_PORT,
        '--user-data-dir=' + udd,
        '--no-first-run',
        '--no-default-browser-check',
        BASE + '/user',
    ],
    { stdio: 'ignore' }
);
let ver = null;
for (let i = 0; i < 60; i++) {
    try {
        ver = await (await fetch('http://127.0.0.1:' + CDP_PORT + '/json/version')).json();
        break;
    } catch {
        await new Promise((r) => setTimeout(r, 500));
    }
}
if (!ver) {
    console.error('Chrome 没起来');
    process.exit(1);
}
console.log('[环境] ' + ver.Browser);
console.log('[文件] 原始 ' + FILE_BYTES.length + ' 字节(含 0x00~0xFF 全字节 + 中文)');
console.log('[目录] 用户默认下载=' + userDir);
console.log('[目录] Fetch 取字节落盘=' + outDir + '\n');

const ws = new WebSocket(ver.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
});
let seq = 0;
const pend = new Map();
const handlers = [];
ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pend.has(m.id)) {
        const { res, rej } = pend.get(m.id);
        pend.delete(m.id);
        if (m.error) rej(new Error(m.error.message || JSON.stringify(m.error)));
        else res(m.result);
    } else if (m.method) {
        for (const h of handlers) h(m);
    }
});
const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
        const i = ++seq;
        pend.set(i, { res, rej });
        ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
        setTimeout(() => {
            if (pend.has(i)) {
                pend.delete(i);
                rej(new Error(method + ' 超时'));
            }
        }, 15000);
    });

// 用户的下载目录固定到可观察处(模拟「用户自己的下载目录」),之后**全程不再改动它**
await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: userDir });

await new Promise((r) => setTimeout(r, 1500));
const tg = await send('Target.getTargets');
const userT = tg.targetInfos.find((t) => t.type === 'page' && t.url.includes('/user'));
const attU = await send('Target.attachToTarget', { targetId: userT.targetId, flatten: true });
const SU = attU.sessionId;
await send('Runtime.enable', {}, SU);

// ── 开工具窗口(共享默认 context,故带着用户的登录态)──────────────────
const created = await send('Target.createTarget', {
    url: BASE + '/tool',
    newWindow: true,
    background: true,
});
await new Promise((r) => setTimeout(r, 1800));
const attT = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
const ST = attT.sessionId;
await send('Runtime.enable', {}, ST);

// ── 只在工具窗口这个 session 上开 Fetch,拦响应阶段 ────────────────────
const captured = [];
handlers.push(async (m) => {
    if (m.method !== 'Fetch.requestPaused' || m.sessionId !== ST) return;
    const p = m.params;
    const isResponseStage = p.responseStatusCode !== undefined || p.responseHeaders !== undefined;
    if (!isResponseStage) {
        await send('Fetch.continueRequest', { requestId: p.requestId }, ST).catch(() => {});
        return;
    }
    try {
        const body = await send('Fetch.getResponseBody', { requestId: p.requestId }, ST);
        const buf = body.base64Encoded
            ? Buffer.from(body.body, 'base64')
            : Buffer.from(body.body, 'utf-8');
        const cd = (p.responseHeaders || []).find(
            (h) => h.name.toLowerCase() === 'content-disposition'
        );
        const nameFromCd = cd && /filename="?([^"]+)"?/.exec(cd.value);
        const fname = nameFromCd ? nameFromCd[1] : path.basename(new URL(p.request.url).pathname);
        fs.writeFileSync(path.join(outDir, fname), buf);
        captured.push({ url: p.request.url, fname, size: buf.length });
        console.log('  [Fetch] 捕到响应:' + fname + ' —— ' + buf.length + ' 字节');
    } catch (e) {
        console.log('  [Fetch] 取响应体失败:' + e.message.slice(0, 70));
    }
    await send('Fetch.continueResponse', { requestId: p.requestId }, ST).catch(() =>
        send('Fetch.continueRequest', { requestId: p.requestId }, ST).catch(() => {})
    );
});
await send(
    'Fetch.enable',
    { patterns: [{ urlPattern: '*', requestStage: 'Response' }] },
    ST
);
console.log('已在工具窗口 session 上启用 Fetch(响应阶段),用户页 session 未做任何改动\n');

const click = (sid) =>
    send('Runtime.evaluate', { expression: "document.getElementById('dl').click()" }, sid);

console.log('【① / ②】工具窗口触发下载 → Fetch 能否拦到 attachment 响应、字节是否完整');
await click(ST);
await new Promise((r) => setTimeout(r, 4000));

const got = captured.find((c) => /TOOLFILE/.test(c.fname));
const ok1 = !!got;
let ok2 = false;
if (got) {
    const disk = fs.readFileSync(path.join(outDir, got.fname));
    ok2 = disk.length === FILE_BYTES.length && disk.equals(FILE_BYTES);
    console.log(
        '  ✔ 拦到了下载响应 —— ' + got.fname + ' ' + disk.length + ' 字节;' +
            '与原文件逐字节一致:' + (ok2 ? '是 ✔' : '否 ✘(长度 ' + disk.length + ' vs ' + FILE_BYTES.length + ')')
    );
} else {
    console.log('  ✘ Fetch 没拦到下载响应 —— 下载走的是浏览器另一条通路,不经 Fetch');
}

console.log('\n【③】用户页照常下载 —— 行为是否分毫未动');
await click(SU);
await new Promise((r) => setTimeout(r, 4000));
const userFiles = fs.readdirSync(userDir);
const ok3 = userFiles.some((f) => /USERFILE\.bin/.test(f));
console.log('  用户默认下载目录:' + (userFiles.join(', ') || '(空)'));
console.log(
    '  ✔ 用户下载落在自己目录且保留原名:' + (ok3 ? '是 ✔' : '否 ✘')
);
const leaked = fs.readdirSync(outDir).some((f) => /USERFILE/.test(f));
console.log('  ✔ 用户的文件未被我们捕获(不越界):' + (leaked ? '否 ✘ 泄漏了' : '是 ✔'));

console.log('\n────────── 结论 ──────────');
console.log('  ' + (ok1 ? '✔' : '✘') + ' ① Fetch 能拦到 attachment 下载响应');
console.log('  ' + (ok2 ? '✔' : '✘') + ' ② 字节逐字节完整(含 0x00~0xFF 与中文,无截断)');
console.log('  ' + (ok3 ? '✔' : '✘') + ' ③ 用户下载行为分毫未动');
console.log('  ' + (!leaked ? '✔' : '✘') + ' ④ 未越界捕获用户的文件');
console.log('');
if (ok1 && ok2 && ok3 && !leaked) {
    console.log('✔ 共享 context 下「拿到文件字节」与「不碰用户下载」可以两全 ——');
    console.log('  走 CDP Fetch 响应阶段取字节,per-target,不动 Browser.setDownloadBehavior。');
    console.log('  → 「监听模式必须牺牲下载」不成立;要放弃的只是 Playwright 那层 download 封装,不是能力。');
} else if (!ok1) {
    console.log('✘ 下载响应不经 Fetch —— 该路走不通,监听场景确实拿不到浏览器下载的文件。');
} else {
    console.log('✘ 部分不达标,见上表。');
}

await send('Fetch.disable', {}, ST).catch(() => {});
await send('Target.closeTarget', { targetId: created.targetId }).catch(() => {});
ws.close();
try {
    proc.kill();
} catch {
    /* ignore */
}
server.close();
setTimeout(() => process.exit(0), 500);
