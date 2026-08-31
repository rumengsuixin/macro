// 旁路监听 · 下载捕获自检(端到端,需本机 Chrome)。
//
// 这条能力的全部难点在于「范围」:`connectOverCDP` 的下载行为是**浏览器级**的,
// 一旦用 Playwright/`Browser.setDownloadBehavior` 那套改,用户自己点的下载会被一起接管
// (见 verify-download-scope-precise 的实测)。所以实现改走 **per-target 的 Fetch 拦截**:
// 只在我们自己那个监听窗口的会话上开 Fetch,响应阶段取字节、落到我们自己的目录,
// 再用 `failRequest(Aborted)` 掐掉——这是三选一里唯一不留痕的收尾
// (`continueResponse` 文件照样进用户下载目录,`fulfillRequest(204)` 还留 `.crdownload` 残骸)。
//
// 于是本自检要同时钉住「圈得住」和「圈得准」两面:
//   ① 监听窗口的下载,字节被我们完整接走(内容逐字节相同)
//   ② 这个文件**没有**出现在用户的下载目录里 —— 用户看不见自己没下过的东西
//   ③ 掐掉下载没把监听页掐死 —— 页面还活着、还在采数据
//   ④ **用户自己点的下载照常落进他的下载目录** —— 我们没顺手接管人家的下载
//   ⑤ 用户的那个文件也没跑进我们的捕获目录 —— 两边互不串门
//   ⑥ 通配写成 `*`(会把监听页自身响应全掐死)时拒绝开启,而不是把页面搞白屏
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { PassiveWatcher } from '../dist/core/passive-watcher.js';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39995;
const CDP_PORT = 39996;

// 两边下载的文件名与内容都不同,便于断言「谁的文件到了谁的目录」
const FILES = {
    watch: { name: '监听导出.csv', body: '列A,列B\n监听侧,1\n' },
    user: { name: '用户导出.csv', body: '列A,列B\n用户侧,2\n' },
};

let counter = 1;
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/export') {
        const f = FILES[u.searchParams.get('who')] || FILES.watch;
        const body = Buffer.from(f.body, 'utf-8');
        res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-length': body.length,
            'content-disposition':
                "attachment; filename*=UTF-8''" + encodeURIComponent(f.name),
        });
        res.end(body);
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    // 两个页面都带一个手动触发下载的函数,由自检从外部按需调用(时机可控,不靠页面自己抢跑)
    const dl =
        '<script>window.__dl=function(who){var a=document.createElement("a");' +
        'a.href="/export?who="+who;a.download="";document.body.appendChild(a);a.click()}</script>';
    if (u.pathname === '/watch') {
        res.end('<!doctype html><meta charset="utf-8"><title>被监听页</title>' +
            '<div id="val">当前值:' + counter + '</div>' + dl);
        return;
    }
    res.end('<!doctype html><meta charset="utf-8"><title>用户页</title>' +
        '<div id="mark">用户自己的内容</div>' + dl);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + PORT;

const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-dl-udd-'));
// 用户的「下载目录」:绝不用真实的 Downloads,免得自检往用户桌面环境里丢垃圾
const userDlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-dl-user-'));
const capDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'macro-dl-cap-')), 'files');
const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'macro-dl-out-')), 'watch.jsonl');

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
console.log('[环境] ' + ver.Browser + '(冒充「用户正在用的外部浏览器」)');
console.log('[目录] 用户下载 ' + userDlDir);
console.log('[目录] 我们捕获 ' + capDir + '\n');

// ── 裸 CDP 观察者:独立于被测代码 ─────────────────────────────────────
const ws = new WebSocket(ver.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
});
let seq = 0;
const pend = new Map();
ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pend.has(m.id)) {
        const { res, rej } = pend.get(m.id);
        pend.delete(m.id);
        if (m.error) rej(new Error(m.error.message || JSON.stringify(m.error)));
        else res(m.result);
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

// 把「用户的下载目录」指到临时目录。这是浏览器级设置,正好也代表了用户本来的默认行为 ——
// 若我们的实现越界去改它,后面第 ④ 条就会当场露馅。
await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: userDlDir });

await new Promise((r) => setTimeout(r, 1500));
const targets = await send('Target.getTargets');
const userT = targets.targetInfos.find((t) => t.type === 'page' && t.url.includes('/user'));
const attU = await send('Target.attachToTarget', { targetId: userT.targetId, flatten: true });
const SU = attU.sessionId;
await send('Runtime.enable', {}, SU);

let pass = 0;
let fail = 0;
const check = (ok, label, extra) => {
    console.log('  ' + (ok ? '✔' : '✘') + ' ' + label + (extra ? ' —— ' + extra : ''));
    if (ok) pass++;
    else fail++;
};
const lsDir = (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []);
// Chrome 下载过程中会先落一个 .crdownload,等它消失才算真正下完
const waitFile = async (dir, pred, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const hit = lsDir(dir).find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 250));
    }
    return null;
};

// ── 启动监听(带下载捕获) ────────────────────────────────────────────
const snaps = [];
const downloads = [];
const errors = [];
const external = {
    provider: 'manual',
    endpoint: 'http://127.0.0.1:' + CDP_PORT,
    apiBase: '',
    profileId: '',
    apiKey: '',
    closeOnFinish: true,
};
const watcher = new PassiveWatcher({
    external,
    url: BASE + '/watch',
    extract: { mode: 'single', fields: [{ name: '值', selector: '#val', type: 'text' }] },
    intervalMs: 2000,
    refresh: 'reload',
    outFile,
    download: { urlPattern: '*export*', dir: capDir },
    onSnapshot: (s) => snaps.push(s),
    onDownload: (d) => downloads.push(d),
    onError: (e) => errors.push(e),
});
await watcher.start();
await new Promise((r) => setTimeout(r, 2500));

// 找到我们自己那个监听窗口,从外部让它触发一次下载(时机可控)
const t2 = await send('Target.getTargets');
const watchT = t2.targetInfos.find((t) => t.type === 'page' && t.url.includes('/watch'));
if (!watchT) {
    console.error('没找到监听窗口的 target,自检无法继续');
    process.exit(1);
}
const attW = await send('Target.attachToTarget', { targetId: watchT.targetId, flatten: true });
const SW = attW.sessionId;
await send('Runtime.enable', {}, SW);

console.log('【①②③】监听窗口触发一次下载');
await send('Runtime.evaluate', { expression: 'window.__dl("watch")' }, SW);
const got = await waitFile(capDir, (f) => f.includes('监听导出'));
check(!!got, '① 字节被我们接走并落盘', got || '捕获目录里什么都没有:' + JSON.stringify(lsDir(capDir)));
if (got) {
    const bytes = fs.readFileSync(path.join(capDir, got), 'utf-8');
    check(bytes === FILES.watch.body, '①b 内容逐字节相同(没截断、没改动)', JSON.stringify(bytes));
}
check(downloads.length === 1, '①c 回调报告了 1 个下载', '实际 ' + downloads.length + ' 个');

await new Promise((r) => setTimeout(r, 2000));
const userDirAfterWatch = lsDir(userDlDir);
check(
    userDirAfterWatch.length === 0,
    '② 用户的下载目录里什么都没多出来(不留痕)',
    userDirAfterWatch.join('、') || '(空)'
);

// 掐掉下载不能把页面掐死:再等一轮,看还有没有新快照
const snapCount = snaps.length;
await new Promise((r) => setTimeout(r, 4000));
check(snaps.length > snapCount, '③ 监听页没被掐死,仍在正常采集', snapCount + ' → ' + snaps.length);

// ── ④⑤ 用户自己点下载 ────────────────────────────────────────────────
console.log('\n【④⑤】用户页自己触发一次下载');
await send('Runtime.evaluate', { expression: 'window.__dl("user")' }, SU);
const userGot = await waitFile(
    userDlDir,
    (f) => f.includes('用户导出') && !f.endsWith('.crdownload')
);
check(!!userGot, '④ 用户的下载照常落进他自己的目录', userGot || '实际:' + JSON.stringify(lsDir(userDlDir)));
if (userGot) {
    const b = fs.readFileSync(path.join(userDlDir, userGot), 'utf-8');
    check(b === FILES.user.body, '④b 用户拿到的内容也是完整的', JSON.stringify(b));
}
check(
    !lsDir(capDir).some((f) => f.includes('用户导出')),
    '⑤ 用户的文件没跑进我们的捕获目录',
    lsDir(capDir).join('、')
);

await watcher.stop();

// ── ⑥ 危险通配必须被拒 ───────────────────────────────────────────────
console.log('\n【⑥】把通配写成 `*`(会掐死监听页自身的全部响应)');
const capDir2 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'macro-dl-cap2-')), 'files');
const snaps2 = [];
const watcher2 = new PassiveWatcher({
    external,
    url: BASE + '/watch',
    extract: { mode: 'single', fields: [{ name: '值', selector: '#val', type: 'text' }] },
    intervalMs: 1500,
    refresh: 'reload',
    outFile: outFile + '.2',
    download: { urlPattern: '*', dir: capDir2 },
    onSnapshot: (s) => snaps2.push(s),
    onError: () => undefined,
});
await watcher2.start();
await new Promise((r) => setTimeout(r, 3500));
check(snaps2.length > 0, '⑥ 拒绝开启下载捕获,但监听本身照常工作(不是白屏)', '快照 ' + snaps2.length + ' 次');
await watcher2.stop();

// ── 收尾 ─────────────────────────────────────────────────────────────
await new Promise((r) => setTimeout(r, 800));
const alive = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/version')
    .then(() => true)
    .catch(() => false);
check(alive, '⑦ 全程结束后用户的浏览器还活着');
if (errors.length) {
    console.log('  [监听过程中的告警] ' + errors.join(' | '));
}

ws.close();
proc.kill();
server.close();

console.log('\n────────── 结论 ──────────');
console.log('  通过 ' + pass + ' 项,失败 ' + fail + ' 项');
console.log(fail === 0 ? '✔ 下载捕获圈得住也圈得准:接走了自己的,没碰用户的。' : '✘ 有断言未通过,见上。');
process.exit(fail === 0 ? 0 : 1);
