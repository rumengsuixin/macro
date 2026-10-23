// connectOverCDP({noDefaults:true}) 实测(决定架构选择的最后一环)。
//
// 背景:Playwright 接管浏览器时会对**已存在的默认 context** 施加一批默认覆盖,官方类型文档原文说
// 这些覆盖 "would interfere with existing browser state",并给了 noDefaults 开关关掉它们:
//   · Emulation.setFocusEmulationEnabled(让页面永远自以为有焦点)
//   · media emulation(colorScheme / reducedMotion / forcedColors / contrast)
//   · acceptDownloads
// 这正是「接管用户正在用的浏览器」时必须关掉的东西。本脚本用两个独立 Chrome 实例做 A/B:
//   A 组 connectOverCDP(url)                → 观察污染
//   B 组 connectOverCDP(url,{noDefaults:1}) → 观察是否真的不污染
// 判据取**已被阴性对照证明有效**的指标:让页面先真实失焦,再看接管是否把它翻成 true。
//
// 运行:node scripts/experiments/verify-nodefaults.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39921;
const rows = [];

const HTML = [
    '<!doctype html><meta charset="utf-8"><title>MACROTEST-TITLE</title>',
    '<input id="inp">',
    '<script>window.__blurs=0;window.addEventListener("blur",function(){window.__blurs++})</script>',
].join('\n');
const server = http.createServer((req, res) => {
    const n = req.url.replace(/[^a-z]/gi, '') || 'user';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(HTML.replace('TITLE', n));
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${PORT}`;

async function runCase(label, connectOpts, cdpPort) {
    console.log(`\n══════ ${label} ══════`);
    const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-nd-'));
    const proc = spawn(
        CHROME,
        [
            `--remote-debugging-port=${cdpPort}`,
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
            ver = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
            break;
        } catch {
            await new Promise((r) => setTimeout(r, 500));
        }
    }
    if (!ver) throw new Error('Chrome 没起来');

    // 裸 CDP 作为「不受 Playwright 影响的观察者」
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
    const send = (method, params = {}, sid) =>
        new Promise((res, rej) => {
            const i = ++id;
            pend.set(i, { res, rej });
            ws.send(JSON.stringify({ id: i, method, params, ...(sid ? { sessionId: sid } : {}) }));
            setTimeout(() => {
                if (pend.has(i)) {
                    pend.delete(i);
                    rej(new Error(`${method} 超时`));
                }
            }, 10000);
        });

    await new Promise((r) => setTimeout(r, 1500));
    const tg = await send('Target.getTargets');
    const userT = tg.targetInfos.find((t) => t.type === 'page' && t.url.includes('/user'));
    const att = await send('Target.attachToTarget', { targetId: userT.targetId, flatten: true });
    const S = att.sessionId;
    await send('Runtime.enable', {}, S);
    const probe = async () => {
        const r = await send(
            'Runtime.evaluate',
            {
                expression:
                    'JSON.stringify({f:document.hasFocus(),' +
                    'dark:matchMedia("(prefers-color-scheme: dark)").matches,' +
                    'motion:matchMedia("(prefers-reduced-motion: reduce)").matches,' +
                    'b:window.__blurs})',
                returnByValue: true,
            },
            S
        );
        return JSON.parse(r.result.value);
    };

    // 关键:先让用户页**真实失焦**(已被阴性对照证明这一步确实有效)
    const decoy = await send('Target.createTarget', { url: `${BASE}/decoy`, newWindow: true, background: false });
    await new Promise((r) => setTimeout(r, 2000));
    const beforeConnect = await probe();
    console.log(
        `  [接管前] hasFocus=${beforeConnect.f} dark=${beforeConnect.dark} reduceMotion=${beforeConnect.motion} blur次数=${beforeConnect.b}`
    );
    if (beforeConnect.f !== false) {
        console.log('  ⚠ 用户页没能进入失焦状态,本组判据失效');
    }

    // 接管
    const pw = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, connectOpts);
    const pctx = pw.contexts()[0];
    let claimed = null;
    for (let i = 0; i < 30; i++) {
        claimed = pctx.pages().find((p) => p.url().includes('/user'));
        if (claimed) break;
        await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, 1500));
    const afterConnect = await probe();
    console.log(
        `  [接管后] hasFocus=${afterConnect.f} dark=${afterConnect.dark} reduceMotion=${afterConnect.motion} blur次数=${afterConnect.b}`
    );

    const polluted = beforeConnect.f === false && afterConnect.f === true;
    console.log(
        `  => 焦点感知${polluted ? '被污染(false → true)⚠' : '未被污染 ✔'}` +
            `;Playwright 认领用户页:${claimed ? '是' : '否'}`
    );
    rows.push({
        label,
        beforeFocus: beforeConnect.f,
        afterFocus: afterConnect.f,
        polluted,
        claimed: !!claimed,
    });

    ws.close();
    await pw.close().catch(() => {});
    try {
        proc.kill();
    } catch {
        /* ignore */
    }
    await new Promise((r) => setTimeout(r, 800));
    return polluted;
}

const aPolluted = await runCase('A 组:connectOverCDP(url) —— 现有代码的做法', undefined, 39922);
const bPolluted = await runCase('B 组:connectOverCDP(url, {noDefaults:true})', { noDefaults: true }, 39923);

console.log('\n────────── 结论 ──────────');
for (const r of rows) {
    console.log(
        `  ${r.label}\n    hasFocus ${r.beforeFocus} → ${r.afterFocus}  ` +
            `${r.polluted ? '[污染]' : '[干净]'}  认领用户页=${r.claimed}`
    );
}
if (aPolluted && !bPolluted) {
    console.log('\n✔ 结论成立:现有做法会污染用户页面的焦点感知,noDefaults:true 能消除它。');
} else if (!aPolluted && !bPolluted) {
    console.log('\n? 两组都没测出污染 —— 可能失焦步骤未生效,或该版本行为不同。结论不成立,勿采信。');
} else {
    console.log('\n? 结果异常(B 组也污染 / A 组反而干净),需进一步排查。');
}

server.close();
setTimeout(() => process.exit(0), 500);
