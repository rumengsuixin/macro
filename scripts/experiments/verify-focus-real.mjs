// 焦点实测(第四轮:换掉失灵的指标)。
//
// 前情:document.hasFocus() 被证明测不出任何东西——连 bringToFront / activateTarget / 页面内 blur()
// 都毫无反应。根因怀疑是 Playwright 接管时开了 Emulation.setFocusEmulationEnabled,
// 让页面**永远认为自己有焦点**。本轮换两个不受其影响的指标:
//   ① 系统前台窗口标题(Win32 GetForegroundWindow)——真正的「用户视角」
//   ② 纯裸 CDP 连接(不挂 Playwright)下的 document.hasFocus / visibilityState
// 并顺带确证焦点模拟这件事本身(它意味着 Playwright 会污染用户页面的焦点感知)。
//
// 运行:node scripts/experiments/verify-focus-real.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import WebSocket from 'ws';

const PORT = 39911;
const CDP_PORT = 39912;
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const results = [];
function note(name, detail) {
    results.push({ name, detail });
    console.log(`  ${name} — ${detail}`);
}

// ── 系统前台窗口标题(Win32) ──────────────────────────────────────────
const PS_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class FgWin {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
}
"@
$h = [FgWin]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][FgWin]::GetWindowText($h, $sb, 512)
Write-Output $sb.ToString()
`;
const psFile = path.join(os.tmpdir(), 'macro-fgwin.ps1');
fs.writeFileSync(psFile, PS_SCRIPT, 'utf-8');
function foregroundWindow() {
    try {
        return execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile], {
            encoding: 'utf-8',
            timeout: 10000,
        }).trim();
    } catch (e) {
        return `(取窗口失败 ${e.message})`;
    }
}

// ── 测试站 ────────────────────────────────────────────────────────────
const HTML = [
    '<!doctype html><meta charset="utf-8"><title>TITLE_HERE</title>',
    '<input id="inp">',
    '<script>',
    '  window.__blurs=0; window.__vis=[];',
    '  window.addEventListener("blur",function(){window.__blurs++});',
    '  document.addEventListener("visibilitychange",function(){window.__vis.push(document.visibilityState)});',
    '</script>',
].join('\n');
const server = http.createServer((req, res) => {
    const name = req.url.replace(/[^a-z]/gi, '') || 'user';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(HTML.replace('TITLE_HERE', `MACROTEST-${name}`));
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${PORT}`;

// ── 起真实 Chrome,**全程只用裸 CDP,不挂 Playwright** ─────────────────
const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-fg-'));
const proc = spawn(
    CHROME,
    [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${udd}`, '--no-first-run', '--no-default-browser-check', `${BASE}/user`],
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
console.log(`[环境] ${ver.Browser},纯裸 CDP(未挂 Playwright)`);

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
const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
        const i = ++id;
        pend.set(i, { res, rej });
        ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
        setTimeout(() => {
            if (pend.has(i)) {
                pend.delete(i);
                rej(new Error(`${method} 超时`));
            }
        }, 10000);
    });

// 附到用户页
await new Promise((r) => setTimeout(r, 1500));
const tgs = await send('Target.getTargets');
const userT = tgs.targetInfos.find((t) => t.type === 'page' && t.url.includes('/user'));
const att = await send('Target.attachToTarget', { targetId: userT.targetId, flatten: true });
const S = att.sessionId;
await send('Runtime.enable', {}, S);
const probe = async () => {
    const r = await send(
        'Runtime.evaluate',
        {
            expression:
                'JSON.stringify({f:document.hasFocus(),v:document.visibilityState,b:window.__blurs,vl:window.__vis.join("|")})',
            returnByValue: true,
        },
        S
    );
    return JSON.parse(r.result.value);
};

console.log('\n【基线】');
await new Promise((r) => setTimeout(r, 1200));
const fg0 = foregroundWindow();
const p0 = await probe();
note('系统前台窗口', `"${fg0}"`);
note('用户页(裸 CDP 测)', `hasFocus=${p0.f} visible=${p0.v} blur次数=${p0.b}`);

// ── 阴性对照:裸 CDP 下,activateTarget 能不能打翻指标 ─────────────────
console.log('\n【阴性对照】裸 CDP 下 activateTarget 到新窗口(理应抢焦点)');
const fgT = await send('Target.createTarget', { url: `${BASE}/other`, newWindow: true, background: false });
await new Promise((r) => setTimeout(r, 2000));
const fg1 = foregroundWindow();
const p1 = await probe();
note('系统前台窗口', `"${fg0}" → "${fg1}"` + (fg1 !== fg0 ? '   [变了 → 指标有效]' : '   [没变]'));
note('用户页 hasFocus', `${p0.f} → ${p1.f}` + (p1.f !== p0.f ? '   [变了 → 裸 CDP 下该指标有效]' : '   [没变]'));
note('用户页 blur 计数', `${p0.b} → ${p1.b}`);
const metricWorks = fg1 !== fg0 || p1.f !== p0.f || p1.b !== p0.b;
console.log(
    metricWorks
        ? '  => 指标能被打翻,后续结论可信 ✔'
        : '  => 指标仍打不翻,本轮亦无效 ✘'
);
await send('Target.closeTarget', { targetId: fgT.targetId }).catch(() => {});
await new Promise((r) => setTimeout(r, 1500));

// ── 正题:background:true 到底抢不抢 ──────────────────────────────────
console.log('\n【正题 A】createTarget(newWindow:true, background:true)');
await send('Target.activateTarget', { targetId: userT.targetId }).catch(() => {});
await new Promise((r) => setTimeout(r, 1500));
const fgA0 = foregroundWindow();
const pA0 = await probe();
const bgT = await send('Target.createTarget', { url: `${BASE}/tool`, newWindow: true, background: true });
await new Promise((r) => setTimeout(r, 2500));
const fgA1 = foregroundWindow();
const pA1 = await probe();
note('系统前台窗口', `"${fgA0}" → "${fgA1}"` + (fgA1 === fgA0 ? '   [未抢 ✔]' : '   [抢了 ✘]'));
note('用户页 hasFocus', `${pA0.f} → ${pA1.f}`);
note('用户页 visibility', `${pA0.v} → ${pA1.v}`);
note('用户页 blur 计数', `${pA0.b} → ${pA1.b}`);

// ── 正题 B:在后台窗口里导航 + 提取,用户窗口是否被打扰 ─────────────────
console.log('\n【正题 B】后台窗口里导航/提取时,用户窗口是否被打扰');
const attB = await send('Target.attachToTarget', { targetId: bgT.targetId, flatten: true });
const SB = attB.sessionId;
await send('Page.enable', {}, SB);
await send('Runtime.enable', {}, SB);
for (const p of [1, 2, 3]) {
    await send('Page.navigate', { url: `${BASE}/list${p}` }, SB);
    await new Promise((r) => setTimeout(r, 700));
}
const fgB1 = foregroundWindow();
const pB1 = await probe();
note('系统前台窗口', `"${fgA1}" → "${fgB1}"` + (fgB1 === fgA1 ? '   [未被打扰 ✔]' : '   [被打扰 ✘]'));
note('用户页 blur 计数', `${pA1.b} → ${pB1.b}` + (pB1.b === pA1.b ? '   [没触发 blur ✔]' : '   [触发了 blur ✘]'));
note('用户页 visibility 变更记录', pB1.vl || '(无变更)');

// ── 正题 C:确证 Playwright 的焦点模拟 ────────────────────────────────
console.log('\n【正题 C】确证 Playwright 是否开了焦点模拟(污染页面焦点感知)');
const { chromium } = await import('playwright');
const pw = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
const pctx = pw.contexts()[0];
let pwUserPage = null;
for (let i = 0; i < 30; i++) {
    pwUserPage = pctx.pages().find((p) => p.url().includes('/user'));
    if (pwUserPage) break;
    await new Promise((r) => setTimeout(r, 250));
}
await new Promise((r) => setTimeout(r, 1200));
// 挂上 Playwright 之后,再从**裸 CDP** 侧读同一个页面的 hasFocus
const pC = await probe();
const fgC = foregroundWindow();
note('挂 Playwright 后,前台窗口', `"${fgB1}" → "${fgC}"`);
note(
    '挂 Playwright 后,用户页 hasFocus(裸 CDP 读)',
    `${pB1.f} → ${pC.f}` +
        (pC.f && !pB1.f
            ? '   [被翻成 true → 确证有焦点模拟,页面焦点感知被污染 ⚠]'
            : pC.f === pB1.f
              ? '   [未变]'
              : '')
);

console.log('\n────────── 汇总 ──────────');
for (const r of results) console.log(`  ${r.name} — ${r.detail}`);

ws.close();
await pw.close().catch(() => {});
try {
    proc.kill();
} catch {
    /* ignore */
}
server.close();
setTimeout(() => process.exit(0), 500);
