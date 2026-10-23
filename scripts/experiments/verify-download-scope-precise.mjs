// 精确验证:下载行为的**作用域**到底是 browser 级还是 target 级。
//
// 上一轮 verify-download-scoped 测出「工具窗口能捕获、但用户下载也被带偏」,
// 怀疑 Browser.setDownloadBehavior 带 sessionId 只是「不报错」,实际仍是 browser 全局生效。
// 本脚本把三条候选路径逐一钉死:
//   路径①  Browser.setDownloadBehavior + sessionId        → 真 per-target 吗?
//   路径②  Page.setDownloadBehavior(已废弃)               → 当前内核还在吗?
//   路径③  Browser.setDownloadBehavior + browserContextId → 能只圈住独立 context 吗?
// 判据统一:全局先指向 userDir,再对工具侧指向 toolDir,然后**两边各下一次**,看文件各自落到哪。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39951;
const CDP_PORT = 39952;

const server = http.createServer((req, res) => {
    if (req.url.startsWith('/file')) {
        const tag = req.url.includes('tool') ? 'TOOLFILE' : 'USERFILE';
        res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="' + tag + '.txt"',
        });
        res.end(tag + '-' + 'x'.repeat(100));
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
const udd = mk('macro-sc-');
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
console.log('[环境] ' + ver.Browser + '\n');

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
                rej(new Error('超时'));
            }
        }, 12000);
    });

const ls = (d) => {
    try {
        return fs.readdirSync(d);
    } catch {
        return [];
    }
};
const show = (d) => ls(d).join(', ') || '(空)';

await new Promise((r) => setTimeout(r, 1500));
const tg = await send('Target.getTargets');
const userT = tg.targetInfos.find((t) => t.type === 'page' && t.url.includes('/user'));
const attU = await send('Target.attachToTarget', { targetId: userT.targetId, flatten: true });
const SU = attU.sessionId;
await send('Runtime.enable', {}, SU);

async function openTool(browserContextId) {
    const p = { url: BASE + '/tool', newWindow: true, background: true };
    if (browserContextId) p.browserContextId = browserContextId;
    const c = await send('Target.createTarget', p);
    await new Promise((r) => setTimeout(r, 1800));
    const a = await send('Target.attachToTarget', { targetId: c.targetId, flatten: true });
    await send('Runtime.enable', {}, a.sessionId);
    return { tid: c.targetId, sid: a.sessionId };
}
const click = (sid) =>
    send('Runtime.evaluate', { expression: "document.getElementById('dl').click()" }, sid);

async function trial(name, setup) {
    console.log('\n══════ ' + name + ' ══════');
    const userDir = mk('macro-U-');
    const toolDir = mk('macro-T-');
    // 全局基线:一切下载默认落用户目录
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: userDir });
    let tool;
    try {
        tool = await setup(toolDir);
    } catch (e) {
        console.log('  ✘ 该路径不可用:' + e.message.slice(0, 90));
        return { name, usable: false };
    }
    console.log('  设置成功,开始两边各下一次');
    await click(tool.sid);
    await new Promise((r) => setTimeout(r, 2500));
    await click(SU);
    await new Promise((r) => setTimeout(r, 2500));

    const u = show(userDir);
    const t = show(toolDir);
    console.log('  用户目录:' + u);
    console.log('  工具目录:' + t);
    const userStayed = /USERFILE/.test(u);
    const toolCaught = ls(toolDir).length > 0 && !/USERFILE/.test(t);
    const userLeaked = /USERFILE/i.test(t);
    console.log(
        '  => 用户下载留在自己目录:' + (userStayed ? '是 ✔' : '否 ✘') +
            ';工具下载被单独圈住:' + (toolCaught ? '是 ✔' : '否 ✘') +
            (userLeaked ? ';⚠ 用户的文件泄漏进了工具目录' : '')
    );
    await send('Target.closeTarget', { targetId: tool.tid }).catch(() => {});
    await new Promise((r) => setTimeout(r, 800));
    return { name, usable: true, userStayed, toolCaught, isolated: userStayed && toolCaught };
}

const out = [];

// 路径① Browser.setDownloadBehavior + sessionId
out.push(
    await trial('路径① Browser.setDownloadBehavior 带 sessionId', async (toolDir) => {
        const tool = await openTool();
        await send(
            'Browser.setDownloadBehavior',
            { behavior: 'allowAndName', downloadPath: toolDir, eventsEnabled: true },
            tool.sid
        );
        return tool;
    })
);

// 路径② Page.setDownloadBehavior(deprecated)
out.push(
    await trial('路径② Page.setDownloadBehavior(已废弃)', async (toolDir) => {
        const tool = await openTool();
        await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: toolDir }, tool.sid);
        return tool;
    })
);

// 路径③ 独立 browser context + browserContextId
out.push(
    await trial('路径③ 独立 browserContext + browserContextId', async (toolDir) => {
        const bc = await send('Target.createBrowserContext', {});
        const tool = await openTool(bc.browserContextId);
        await send('Browser.setDownloadBehavior', {
            behavior: 'allowAndName',
            downloadPath: toolDir,
            eventsEnabled: true,
            browserContextId: bc.browserContextId,
        });
        tool.bc = bc.browserContextId;
        return tool;
    })
);

console.log('\n────────── 结论 ──────────');
for (const r of out) {
    if (!r.usable) {
        console.log('  ✘ ' + r.name + ' —— 内核不支持');
        continue;
    }
    console.log(
        '  ' + (r.isolated ? '✔' : '✘') + ' ' + r.name +
            ' —— 用户不受影响=' + r.userStayed + ' 工具被圈住=' + r.toolCaught
    );
}
const win = out.find((r) => r.isolated);
console.log('');
if (win) {
    console.log('✔ 存在真正 per-target/per-context 的下载隔离:' + win.name);
    console.log('  → 「监听模式必须牺牲下载」不成立。');
} else {
    console.log('✘ 三条路径都做不到「只圈工具窗口、不动用户」。');
    console.log('  → 下载行为在当前内核是 browser 级的,共享 context 时无法按 target 分割。');
    console.log('  → 若监听场景要文件,应绕开浏览器下载栈(走 CDP Fetch 拿响应体),而非改下载行为。');
}

ws.close();
try {
    proc.kill();
} catch {
    /* ignore */
}
server.close();
setTimeout(() => process.exit(0), 500);
