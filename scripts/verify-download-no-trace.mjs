// 收尾验证:工具窗口取到字节后,能否**不在用户的下载目录留痕**。
//
// verify-download-via-fetch 已证明「Fetch 响应阶段取字节」四项全绿,但暴露一个副作用:
// 我们只是复制了一份字节,浏览器那条下载仍然走完 —— 工具窗口的文件也落进了**用户的下载目录**。
// 用户会看见一个自己没下过的文件,这就是留痕,违背「无感」前提。
// 本脚本比较三种收尾动作,看哪种能「拿到字节 + 用户目录零留痕 + 不弄坏页面」:
//   收尾A  continueResponse         → 已知会留痕(作为对照)
//   收尾B  failRequest(Aborted)     → 下载被掐,页面会不会报错?
//   收尾C  fulfillRequest(204 空体) → 用无害响应顶掉,浏览器不再认为这是下载?
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39971;
const CDP_PORT = 39972;
const FILE_BYTES = Buffer.concat([
    Buffer.from('NO-TRACE-PROBE\n', 'utf-8'),
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
    Buffer.from('内容-'.repeat(1000), 'utf-8'),
]);

const server = http.createServer((req, res) => {
    if (req.url.startsWith('/file')) {
        res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="PROBE.bin"',
            'content-length': String(FILE_BYTES.length),
        });
        res.end(FILE_BYTES);
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
        '<!doctype html><meta charset="utf-8"><title>tool</title>' +
            '<script>window.__err=[];window.addEventListener("error",e=>window.__err.push(String(e.message)))</script>' +
            '<a id="dl" href="/file" download>下载</a><div id="alive">页面存活</div>'
    );
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + PORT;

const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const udd = mk('macro-nt-');
const userDir = mk('macro-userdl-');
const proc = spawn(
    CHROME,
    [
        '--remote-debugging-port=' + CDP_PORT,
        '--user-data-dir=' + udd,
        '--no-first-run',
        '--no-default-browser-check',
        'about:blank',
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
console.log('[环境] ' + ver.Browser + '  原始文件 ' + FILE_BYTES.length + ' 字节\n');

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

await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: userDir });

async function trial(label, finish) {
    console.log('══════ ' + label + ' ══════');
    for (const f of fs.readdirSync(userDir)) {
        try {
            fs.unlinkSync(path.join(userDir, f));
        } catch {
            /* 有 .crdownload 占用则跳过 */
        }
    }
    const c = await send('Target.createTarget', { url: BASE + '/tool', newWindow: true, background: true });
    await new Promise((r) => setTimeout(r, 1800));
    const a = await send('Target.attachToTarget', { targetId: c.targetId, flatten: true });
    const S = a.sessionId;
    await send('Runtime.enable', {}, S);

    let bytes = null;
    const h = async (m) => {
        if (m.method !== 'Fetch.requestPaused' || m.sessionId !== S) return;
        const p = m.params;
        const isResp = p.responseStatusCode !== undefined || p.responseHeaders !== undefined;
        if (!isResp || !/\/file/.test(p.request.url)) {
            await send(isResp ? 'Fetch.continueResponse' : 'Fetch.continueRequest', { requestId: p.requestId }, S).catch(
                () => {}
            );
            return;
        }
        try {
            const b = await send('Fetch.getResponseBody', { requestId: p.requestId }, S);
            bytes = b.base64Encoded ? Buffer.from(b.body, 'base64') : Buffer.from(b.body, 'utf-8');
        } catch (e) {
            console.log('  取字节失败:' + e.message.slice(0, 60));
        }
        await finish(p.requestId, S);
    };
    handlers.push(h);
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Response' }] }, S);
    await send('Runtime.evaluate', { expression: "document.getElementById('dl').click()" }, S);
    await new Promise((r) => setTimeout(r, 4000));

    const files = fs.readdirSync(userDir).filter((f) => !/^\./.test(f));
    const alive = await send(
        'Runtime.evaluate',
        {
            expression:
                'JSON.stringify({alive:!!document.getElementById("alive"),' +
                'text:(document.getElementById("alive")||{}).textContent||"",' +
                'errs:(window.__err||[]).length})',
            returnByValue: true,
        },
        S
    ).catch(() => ({ result: { value: '{"alive":false,"errs":-1}' } }));
    const st = JSON.parse(alive.result.value);

    const gotBytes = !!bytes && bytes.equals(FILE_BYTES);
    const noTrace = files.length === 0;
    console.log('  字节完整取到:' + (gotBytes ? '是 ✔' : bytes ? '否(长度 ' + bytes.length + ')✘' : '否 ✘'));
    console.log('  用户下载目录:' + (files.join(', ') || '(空)') + '  → ' + (noTrace ? '零留痕 ✔' : '有留痕 ✘'));
    console.log('  页面存活:' + (st.alive ? '是 ✔' : '否 ✘') + '  JS 错误数:' + st.errs);
    console.log('');

    handlers.splice(handlers.indexOf(h), 1);
    await send('Fetch.disable', {}, S).catch(() => {});
    await send('Target.closeTarget', { targetId: c.targetId }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1000));
    return { label, gotBytes, noTrace, alive: st.alive, errs: st.errs };
}

const rs = [];
rs.push(await trial('收尾A continueResponse(对照)', (rid, S) => send('Fetch.continueResponse', { requestId: rid }, S).catch(() => {})));
rs.push(
    await trial('收尾B failRequest(Aborted)', (rid, S) =>
        send('Fetch.failRequest', { requestId: rid, errorReason: 'Aborted' }, S).catch(() => {})
    )
);
rs.push(
    await trial('收尾C fulfillRequest(204 空体)', (rid, S) =>
        send('Fetch.fulfillRequest', { requestId: rid, responseCode: 204, responseHeaders: [] }, S).catch(() => {})
    )
);

console.log('────────── 结论 ──────────');
for (const r of rs) {
    const win = r.gotBytes && r.noTrace && r.alive;
    console.log(
        '  ' + (win ? '✔' : '✘') + ' ' + r.label +
            ' —— 取到字节=' + r.gotBytes + ' 零留痕=' + r.noTrace + ' 页面存活=' + r.alive + ' 错误=' + r.errs
    );
}
const best = rs.find((r) => r.gotBytes && r.noTrace && r.alive);
console.log('');
if (best) {
    console.log('✔ 存在「拿到完整字节 + 用户目录零留痕 + 页面不坏」的收尾动作:' + best.label);
} else {
    console.log('✘ 没有一种收尾能同时满足三项 —— 工具窗口下载必然在用户的下载目录留下痕迹。');
}

ws.close();
try {
    proc.kill();
} catch {
    /* ignore */
}
server.close();
setTimeout(() => process.exit(0), 500);
