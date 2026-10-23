// 「监听模式下能否既不干扰用户、又捕获工具窗口自己的下载」实测。
//
// 背景:noDefaults 是粗粒度开关,为了关掉焦点模拟,连带把 acceptDownloads 也交还给了浏览器,
// 于是 Playwright 的 context.on('download') 不再触发 —— 一度被我当成「必须牺牲下载」。
// 但这个结论下得太快,有两件事没查:
//   ① 反过来说,**不加** noDefaults 时 Playwright 发的是 browser 级的
//      Browser.setDownloadBehavior({behavior:'allowAndName'}),它会把**用户自己**的下载也劫持走
//      (改名成 guid 扔进 Playwright 的 artifacts 目录)——这对监听场景是比焦点污染严重得多的干扰。
//   ② 下载行为能不能**只对工具窗口那个 target** 设置?若能,则两全:用户的下载照旧,工具窗口的能捕获。
//
// 本脚本逐项验证:
//   A. 不加 noDefaults 时,用户页的下载是否真的被劫持(证实①是真问题,还是我的臆测)
//   B. Page.setDownloadBehavior(per-target)在当前内核上是否还可用
//   C. noDefaults + per-target 设置 + 自行监听 downloadWillBegin/downloadProgress,能否捕获工具窗口的下载
//   D. 在 C 的配置下,用户页的下载是否**不受影响**(落到浏览器默认目录、保留原文件名)
//
// 运行:node scripts/experiments/verify-download-scoped.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39941;
const results = [];
function note(name, detail, verdict) {
    results.push({ name, detail, verdict });
    const mark = verdict === 'ok' ? '✔' : verdict === 'no' ? '✘' : ' ';
    console.log(`  ${mark} ${name} — ${detail}`);
}

// ── 测试站:一个页面 + 一个可下载文件 ──────────────────────────────────
const FILE_BODY = '这是被下载的内容-' + 'x'.repeat(200);
const server = http.createServer((req, res) => {
    if (req.url.startsWith('/file')) {
        res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="macro-test-file.txt"',
        });
        res.end(FILE_BODY);
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
        '<!doctype html><meta charset="utf-8"><title>' +
            (req.url.includes('tool') ? '工具窗口' : '用户页') +
            '</title><a id="dl" href="/file" download>下载</a>'
    );
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${PORT}`;

// ── 起 Chrome,指定一个干净的默认下载目录以便观察「用户视角」 ──────────
const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-dl-'));
const userDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-userdl-'));
const toolDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-tooldl-'));
const CDP_PORT = 39942;
const proc = spawn(
    CHROME,
    [
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${udd}`,
        '--no-first-run',
        '--no-default-browser-check',
        `${BASE}/user`,
    ],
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
console.log(`[环境] ${ver.Browser}`);
console.log(`[目录] 用户默认下载=${userDownloadDir}`);
console.log(`[目录] 工具专用下载=${toolDownloadDir}\n`);

// ── 裸 CDP ────────────────────────────────────────────────────────────
const ws = new WebSocket(ver.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
});
let seq = 0;
const pend = new Map();
const events = [];
ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pend.has(m.id)) {
        const { res, rej } = pend.get(m.id);
        pend.delete(m.id);
        if (m.error) rej(new Error(JSON.stringify(m.error)));
        else res(m.result);
    } else if (m.method) {
        events.push(m);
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
                rej(new Error(`${method} 超时`));
            }
        }, 12000);
    });

// 把浏览器的默认下载目录指到我们能观察的地方(模拟「用户自己的下载目录」)
await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: userDownloadDir });

const lsCount = (d) => {
    try {
        return fs.readdirSync(d).filter((f) => !f.endsWith('.crdownload')).length;
    } catch {
        return 0;
    }
};
const lsNames = (d) => {
    try {
        return fs.readdirSync(d).join(', ') || '(空)';
    } catch {
        return '(读不到)';
    }
};

await new Promise((r) => setTimeout(r, 1200));
const tg = await send('Target.getTargets');
const userT = tg.targetInfos.find((t) => t.type === 'page' && t.url.includes('/user'));

// ══════════════════════════════════════════════════════════════════════
// A. 不加 noDefaults 时,用户页的下载会不会被 Playwright 劫持
// ══════════════════════════════════════════════════════════════════════
console.log('\n【A】不加 noDefaults 接管 → 用户自己的下载会被劫持吗?');
const { chromium } = await import('playwright');
const pwA = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
await new Promise((r) => setTimeout(r, 1500));

const attU = await send('Target.attachToTarget', { targetId: userT.targetId, flatten: true });
const SU = attU.sessionId;
await send('Runtime.enable', {}, SU);

const beforeA = lsCount(userDownloadDir);
await send('Runtime.evaluate', { expression: "document.getElementById('dl').click()" }, SU);
await new Promise((r) => setTimeout(r, 3000));
const afterA = lsCount(userDownloadDir);
const hijacked = afterA === beforeA;
note(
    '用户点下载后,文件落到用户目录了吗',
    `用户目录文件数 ${beforeA} → ${afterA}(内容:${lsNames(userDownloadDir)})` +
        (hijacked ? '   [没落下 → 被劫持了 ✘]' : '   [正常落下 ✔]'),
    hijacked ? 'no' : 'ok'
);
if (hijacked) {
    console.log('     → 印证:接管模式下 Playwright 的 acceptDownloads 是 browser 级劫持,会伤到用户自己的下载。');
}
await pwA.close().catch(() => {});
await new Promise((r) => setTimeout(r, 1200));
// 还原下载目录(pwA 可能改过)
await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: userDownloadDir });

// ══════════════════════════════════════════════════════════════════════
// B+C+D. noDefaults + 只对工具窗口设下载行为
// ══════════════════════════════════════════════════════════════════════
console.log('\n【B】noDefaults 接管 + 开工具窗口 + 尝试 per-target 设置下载行为');
const pwB = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`, { noDefaults: true });
const created = await send('Target.createTarget', {
    url: `${BASE}/tool`,
    newWindow: true,
    background: true,
});
const toolTid = created.targetId;
await new Promise((r) => setTimeout(r, 2000));

const attT = await send('Target.attachToTarget', { targetId: toolTid, flatten: true });
const ST = attT.sessionId;
await send('Page.enable', {}, ST);
await send('Runtime.enable', {}, ST);

// 关键一问:能不能只对这个 target 设下载行为?
let perTargetOk = false;
let perTargetErr = '';
try {
    await send(
        'Browser.setDownloadBehavior',
        { behavior: 'allowAndName', downloadPath: toolDownloadDir, eventsEnabled: true },
        ST // ← 带 sessionId 发送 = 尝试作用于该 target
    );
    perTargetOk = true;
} catch (e) {
    perTargetErr = e.message;
}
note(
    'Browser.setDownloadBehavior 带 sessionId 发送',
    perTargetOk ? '被接受' : `被拒绝:${perTargetErr.slice(0, 80)}`,
    perTargetOk ? 'ok' : 'no'
);

// 退路:Page.setDownloadBehavior(已废弃,但部分内核仍在)
if (!perTargetOk) {
    try {
        await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: toolDownloadDir }, ST);
        perTargetOk = true;
        note('退路 Page.setDownloadBehavior', '可用', 'ok');
    } catch (e) {
        note('退路 Page.setDownloadBehavior', `不可用:${e.message.slice(0, 60)}`, 'no');
    }
}

console.log('\n【C】工具窗口触发下载 —— 能捕获吗?');
events.length = 0;
const beforeTool = lsCount(toolDownloadDir);
await send('Runtime.evaluate', { expression: "document.getElementById('dl').click()" }, ST);
await new Promise((r) => setTimeout(r, 3500));
const afterTool = lsCount(toolDownloadDir);
const dlEvents = events.filter((e) => String(e.method).startsWith('Browser.download'));
note(
    '工具窗口下载落盘',
    `工具目录文件数 ${beforeTool} → ${afterTool}(内容:${lsNames(toolDownloadDir)})`,
    afterTool > beforeTool ? 'ok' : 'no'
);
note(
    'CDP 下载事件',
    dlEvents.length
        ? `${dlEvents.length} 条:${dlEvents
              .map((e) => `${e.method.replace('Browser.', '')}(${e.params.suggestedFilename || e.params.state || ''})`)
              .join(' → ')}`
        : '(无) —— 需 eventsEnabled:true 且该内核支持',
    dlEvents.length ? 'ok' : 'no'
);

console.log('\n【D】同一时刻,用户页的下载是否不受影响?');
const beforeU2 = lsCount(userDownloadDir);
await send('Runtime.evaluate', { expression: "document.getElementById('dl').click()" }, SU);
await new Promise((r) => setTimeout(r, 3500));
const afterU2 = lsCount(userDownloadDir);
const userNames = lsNames(userDownloadDir);
const userKeptName = /macro-test-file/.test(userNames);
note(
    '用户下载落到用户自己的目录',
    `用户目录文件数 ${beforeU2} → ${afterU2}(内容:${userNames})`,
    afterU2 > beforeU2 ? 'ok' : 'no'
);
note(
    '用户下载保留了原文件名(未被改成 guid)',
    userKeptName ? '是 ✔' : '否 —— 文件名被改写 ✘',
    userKeptName ? 'ok' : 'no'
);

// ── 汇总 ──────────────────────────────────────────────────────────────
console.log('\n────────── 汇总 ──────────');
for (const r of results) {
    const mark = r.verdict === 'ok' ? '✔' : r.verdict === 'no' ? '✘' : ' ';
    console.log(`  ${mark} ${r.name} — ${r.detail}`);
}
const toolOk = afterTool > beforeTool;
const userOk = afterU2 > beforeU2 && userKeptName;
console.log('');
if (toolOk && userOk) {
    console.log('✔ 两全成立:工具窗口的下载被捕获到专用目录,用户自己的下载不受任何影响。');
    console.log('  → 「监听模式必须牺牲下载」这个结论**不成立**,是我此前下得太快。');
} else if (!toolOk && userOk) {
    console.log('✘ 工具窗口的下载没能捕获(用户侧倒是没被影响)。');
    console.log('  → 监听模式下若确实需要下载,得另想办法(如响应体直取,不走浏览器下载栈)。');
} else if (toolOk && !userOk) {
    console.log('✘ 捕获到了工具窗口的下载,但把用户的下载也带偏了 —— 不可接受。');
} else {
    console.log('✘ 两侧都不理想,需重新设计。');
}

await pwB.close().catch(() => {});
await send('Target.closeTarget', { targetId: toolTid }).catch(() => {});
ws.close();
try {
    proc.kill();
} catch {
    /* ignore */
}
server.close();
setTimeout(() => process.exit(0), 500);
