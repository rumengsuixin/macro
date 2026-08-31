// AdsPower 定制内核下「工具自己的后台窗口」可行性实测(在真实环境上跑,但零网络请求)。
//
// 前一个脚本(probe-adspower-attach)已确认:不调 /browser/start 就能拿到已运行环境的 CDP 端点。
// 本脚本回答剩下的三个问题——它们都只能在**真实 AdsPower 内核**上验证,标准 Chrome 的结论不能外推:
//   ① Target.createTarget({newWindow:true, background:true}) 在其定制内核上是否可用、是否抢焦点
//   ② 新窗口的**指纹是否与用户主窗口一致**(同 profile 理论上一致,但指纹浏览器改过内核,必须实证)
//   ③ Playwright connectOverCDP({noDefaults:true}) 能否认领该窗口并正常操作
//
// 安全边界(重要):
//   · 新窗口只开 about:blank —— **不发任何网络请求**,故不消耗任何 cookie / 登录态
//   · 全程不碰用户已有的标签页(只读它的指纹与焦点状态,不导航、不点击、不注入持久脚本)
//   · 测完立刻 Target.closeTarget 关掉自己开的窗口,并复核用户的页还在
//   · 绝不调用 /browser/stop,绝不 browser.close()(那会关掉用户正在用的浏览器)
//
// 运行:node scripts/probe-adspower-window.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import WebSocket from 'ws';

// ── 取接口地址(同 adspower provider 的探测逻辑) ────────────────────────
function discoverApiBase() {
    const home = os.homedir();
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const tail = path.join('adspower_global', 'cwd_global', 'source', 'local_api');
    for (const f of [
        path.join(appData, tail),
        path.join(home, '.config', tail),
        path.join(home, 'Library', 'Application Support', tail),
    ]) {
        try {
            const raw = fs.readFileSync(f, 'utf-8').trim();
            const m = /^https?:\/\/([^:/]+)(?::(\d+))?/i.exec(raw);
            if (m) return `http://127.0.0.1:${m[2] || '80'}`;
        } catch {
            /* 试下一个 */
        }
    }
    return 'http://127.0.0.1:50325';
}

const results = [];
function note(name, detail, verdict) {
    results.push({ name, detail, verdict });
    console.log(`  ${name} — ${detail}`);
}

// ── 系统前台窗口标题(唯一可信的「用户视角」焦点指标) ────────────────────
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
const psFile = path.join(os.tmpdir(), 'macro-fgwin-ads.ps1');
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

// ── 指纹采集表达式(在 about:blank 里也全部可用,不发任何请求) ────────────
const FP_EXPR = `(function(){
    function canvasHash(){
        try{
            var c=document.createElement('canvas');c.width=220;c.height=40;
            var x=c.getContext('2d');
            x.textBaseline='top';x.font='14px Arial';
            x.fillStyle='#f60';x.fillRect(0,0,110,20);
            x.fillStyle='#069';x.fillText('MacroFP-\\u4e2d\\u6587-\\u2618',2,2);
            var d=c.toDataURL();var h=0;
            for(var i=0;i<d.length;i++){h=((h<<5)-h+d.charCodeAt(i))|0;}
            return String(h);
        }catch(e){return 'ERR:'+e.message}
    }
    function webgl(){
        try{
            var c=document.createElement('canvas');
            var g=c.getContext('webgl')||c.getContext('experimental-webgl');
            if(!g)return {v:'(no webgl)',r:'(no webgl)'};
            var e=g.getExtension('WEBGL_debug_renderer_info');
            return {v:e?g.getParameter(e.UNMASKED_VENDOR_WEBGL):g.getParameter(g.VENDOR),
                    r:e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):g.getParameter(g.RENDERER)};
        }catch(e){return {v:'ERR',r:e.message}}
    }
    function audio(){
        try{
            var A=window.OfflineAudioContext||window.webkitOfflineAudioContext;
            if(!A)return '(no audio)';
            var c=new A(1,1000,44100);
            return String(c.sampleRate);
        }catch(e){return 'ERR:'+e.message}
    }
    var g=webgl();
    return JSON.stringify({
        ua: navigator.userAgent,
        platform: navigator.platform,
        langs: (navigator.languages||[]).join(','),
        hw: navigator.hardwareConcurrency,
        mem: navigator.deviceMemory,
        screen: [screen.width,screen.height,screen.colorDepth,devicePixelRatio].join('x'),
        tz: (Intl.DateTimeFormat().resolvedOptions()||{}).timeZone,
        tzOffset: new Date().getTimezoneOffset(),
        webdriver: navigator.webdriver,
        secure: window.isSecureContext,
        plugins: navigator.plugins.length,
        canvas: canvasHash(),
        glVendor: g.v,
        glRenderer: g.r,
        audio: audio()
    });
})()`;

// ── 本机测试页(localhost 是安全上下文,与 about:blank 的 opaque origin 对照) ──
const LOCAL_PORT = 39931;
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
        '<!doctype html><meta charset="utf-8"><title>工具窗口</title>' +
            '<ul><li class="r">甲 100</li><li class="r">乙 200</li><li class="r">丙 300</li></ul>'
    );
});
await new Promise((r) => server.listen(LOCAL_PORT, '127.0.0.1', r));
const LOCAL_URL = `http://127.0.0.1:${LOCAL_PORT}/`;

// ── 主流程 ────────────────────────────────────────────────────────────
const apiBase = discoverApiBase();
console.log(`\n接口地址:${apiBase}`);
console.log('本脚本只在环境里开一个 about:blank 后台窗口,不发任何网络请求、不消耗 cookie。\n');

let listRes;
try {
    listRes = await (await fetch(`${apiBase}/api/v1/browser/local-active`, { signal: AbortSignal.timeout(15000) })).json();
} catch (e) {
    console.error(`查询失败:${e.message} —— AdsPower 客户端没启动?`);
    process.exit(1);
}
const env = listRes?.data?.list?.[0];
if (!env) {
    console.error('本机没有已打开的环境。请先在 AdsPower 客户端手动打开一个环境。');
    process.exit(1);
}
console.log(`目标环境:user_id=${env.user_id}  debug_port=${env.debug_port}`);

const verInfo = await (await fetch(`http://127.0.0.1:${env.debug_port}/json/version`, { signal: AbortSignal.timeout(8000) })).json();
console.log(`浏览器内核:${verInfo.Browser}\n`);

// 裸 CDP 连接(先不挂 Playwright,保证焦点/hasFocus 指标未被污染)
const ws = new WebSocket(verInfo.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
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
        if (m.error) rej(new Error(JSON.stringify(m.error)));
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
                rej(new Error(`${method} 超时`));
            }
        }, 15000);
    });

const evalIn = async (sessionId, expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || '页面内求值异常');
    return r.result.value;
};

let toolTargetId = '';
try {
    // ── 基线:用户当前开着什么 ─────────────────────────────────────────
    console.log('【基线】用户当前状态');
    const tg0 = await send('Target.getTargets');
    const userPages = tg0.targetInfos.filter((t) => t.type === 'page');
    note('用户已开页面', `${userPages.length} 个 — ${userPages.map((p) => (p.title || p.url).slice(0, 34)).join(' | ')}`);
    const fg0 = foregroundWindow();
    note('系统前台窗口', `"${fg0}"`);

    const userT = userPages[0];
    const attUser = await send('Target.attachToTarget', { targetId: userT.targetId, flatten: true });
    const SU = attUser.sessionId;
    await send('Runtime.enable', {}, SU);
    const userState0 = JSON.parse(
        await evalIn(SU, 'JSON.stringify({f:document.hasFocus(),v:document.visibilityState,u:location.href})')
    );
    note('用户页焦点/可见性', `hasFocus=${userState0.f} visibility=${userState0.v}`);
    const userFp = JSON.parse(await evalIn(SU, FP_EXPR));
    note('用户页指纹已采集', `UA=${userFp.ua.slice(0, 60)}…  tz=${userFp.tz}  canvas=${userFp.canvas}`);

    // ── ① 开工具自己的后台窗口 ────────────────────────────────────────
    console.log('\n【① 后台窗口】Target.createTarget({newWindow:true, background:true}) → about:blank');
    let created;
    try {
        created = await send('Target.createTarget', { url: 'about:blank', newWindow: true, background: true });
        toolTargetId = created.targetId;
        note('创建结果', `成功,targetId=${toolTargetId.slice(0, 16)}…`, 'ok');
    } catch (e) {
        note('创建结果', `失败:${e.message}`, 'no');
        console.log('\n  ⚠ AdsPower 内核不支持该调用 → 拓扑二不可用,须改走「另起一个环境」(拓扑一)。');
        throw e;
    }
    await new Promise((r) => setTimeout(r, 2500));

    const fg1 = foregroundWindow();
    const stole = fg1 !== fg0;
    note('系统前台窗口', `"${fg0}" → "${fg1}"` + (stole ? '   [抢了焦点 ✘]' : '   [未抢焦点 ✔]'), stole ? 'no' : 'ok');
    const userState1 = JSON.parse(await evalIn(SU, 'JSON.stringify({f:document.hasFocus(),v:document.visibilityState})'));
    note(
        '用户页焦点/可见性',
        `hasFocus ${userState0.f}→${userState1.f}  visibility ${userState0.v}→${userState1.v}` +
            (userState1.f === userState0.f && userState1.v === userState0.v ? '   [未变 ✔]' : '   [变了 ✘]'),
        userState1.f === userState0.f && userState1.v === userState0.v ? 'ok' : 'no'
    );

    // ── ② 指纹一致性 ─────────────────────────────────────────────────
    console.log('\n【② 指纹一致性】新窗口 vs 用户主窗口');
    const attTool = await send('Target.attachToTarget', { targetId: toolTargetId, flatten: true });
    const ST = attTool.sessionId;
    await send('Runtime.enable', {}, ST);
    await send('Page.enable', {}, ST);

    // 先在 about:blank(opaque origin,非安全上下文)采一份
    const blankFp = JSON.parse(await evalIn(ST, FP_EXPR));

    // 再导到本机页(localhost = 安全上下文,与用户页的 https 同级)采第二份
    let toolFp = blankFp;
    let navOk = false;
    try {
        await send('Page.navigate', { url: LOCAL_URL }, ST);
        for (let i = 0; i < 40; i++) {
            await new Promise((r) => setTimeout(r, 250));
            const u = await evalIn(ST, 'location.href');
            if (String(u).startsWith('http://127.0.0.1')) {
                navOk = true;
                break;
            }
        }
        if (navOk) toolFp = JSON.parse(await evalIn(ST, FP_EXPR));
    } catch (e) {
        note('导航到本机页', `失败:${e.message}(环境可能强制走代理),退回 about:blank 结果`);
    }
    note(
        '上下文对照',
        `about:blank secure=${blankFp.secure} mem=${blankFp.mem}` +
            (navOk ? `  →  localhost secure=${toolFp.secure} mem=${toolFp.mem}` : '  (未能导航到本机页)')
    );

    const keys = Object.keys(userFp);
    const diffs = keys.filter((k) => String(userFp[k]) !== String(toolFp[k]));
    for (const k of keys) {
        const same = String(userFp[k]) === String(toolFp[k]);
        const v = String(toolFp[k]);
        console.log(`  ${same ? '同' : '异'}  ${k.padEnd(11)} ${v.length > 66 ? v.slice(0, 66) + '…' : v}` + (same ? '' : `   ← 用户侧:${String(userFp[k]).slice(0, 40)}`));
    }
    note(
        '指纹比对结论',
        diffs.length === 0 ? `${keys.length}/${keys.length} 项完全一致 ✔` : `${diffs.length} 项不一致:${diffs.join(', ')}`,
        diffs.length === 0 ? 'ok' : 'no'
    );

    // ── ③ Playwright 认领(noDefaults) ────────────────────────────────
    console.log('\n【③ Playwright 认领】connectOverCDP({noDefaults:true}) 并操作该窗口');
    const { chromium } = await import('playwright');
    let pw = null;
    try {
        pw = await chromium.connectOverCDP(`http://127.0.0.1:${env.debug_port}`, { noDefaults: true });
        const ctx = pw.contexts()[0];
        let toolPage = null;
        for (let i = 0; i < 40; i++) {
            toolPage = ctx.pages().find((p) => p.url().startsWith('http://127.0.0.1:' + LOCAL_PORT) || p.url() === 'about:blank');
            if (toolPage) break;
            await new Promise((r) => setTimeout(r, 250));
        }
        note('认领工具窗口', toolPage ? `成功(context 内共 ${ctx.pages().length} 个 page)` : '失败(没找到 about:blank)', toolPage ? 'ok' : 'no');

        if (toolPage) {
            // 只在自己的窗口里提取(页面来自本机 http 服务,不碰任何真实站点)
            if (!toolPage.url().startsWith('http://127.0.0.1')) {
                await toolPage.goto(LOCAL_URL);
            }
            const title = await toolPage.title();
            const rows = await toolPage.$$eval('li.r', (els) => els.map((e) => e.textContent.trim()));
            note('在工具窗口里提取', `title="${title}"  采到 ${rows.length} 行 [${rows.join(' / ')}]`, rows.length === 3 ? 'ok' : 'no');
        }

        // 挂上 Playwright 之后,复核用户页是否被污染(用裸 CDP 侧读,不受其影响)
        await new Promise((r) => setTimeout(r, 1200));
        const userState2 = JSON.parse(await evalIn(SU, 'JSON.stringify({f:document.hasFocus(),v:document.visibilityState})'));
        const polluted = userState1.f === false && userState2.f === true;
        note(
            'noDefaults 是否奏效',
            `用户页 hasFocus ${userState1.f} → ${userState2.f}` +
                (polluted ? '   [仍被污染 ✘]' : userState1.f === false ? '   [未被污染 ✔]' : '   [基线本就 true,此项无判别力]'),
            polluted ? 'no' : userState1.f === false ? 'ok' : 'skip'
        );
        const fg2 = foregroundWindow();
        note('系统前台窗口', `"${fg1}" → "${fg2}"` + (fg2 === fg1 ? '   [未被打扰 ✔]' : '   [被打扰 ✘]'), fg2 === fg1 ? 'ok' : 'no');

        // 不调用 pw.close():那可能连带关掉用户的浏览器
        if (pw) await pw._connection?.close?.();
    } catch (e) {
        note('Playwright 接管', `失败:${e.message}`, 'no');
    }
} catch (e) {
    console.error(`\n实测中断:${e.message}`);
} finally {
    // ── 清场:只关自己开的窗口,复核用户的页还在 ────────────────────────
    console.log('\n【清场】');
    if (toolTargetId) {
        try {
            await send('Target.closeTarget', { targetId: toolTargetId });
            note('关闭工具窗口', '已关闭');
        } catch (e) {
            note('关闭工具窗口', `失败:${e.message}(请手动关掉那个空白窗口)`, 'no');
        }
    }
    await new Promise((r) => setTimeout(r, 1200));
    try {
        const tgEnd = await send('Target.getTargets');
        const pagesEnd = tgEnd.targetInfos.filter((t) => t.type === 'page');
        note('用户页面复核', `剩 ${pagesEnd.length} 个 — ${pagesEnd.map((p) => (p.title || p.url).slice(0, 34)).join(' | ')}`);
    } catch {
        /* 连接可能已断 */
    }

    console.log('\n────────── 汇总 ──────────');
    for (const r of results) {
        const mark = r.verdict === 'ok' ? '✔' : r.verdict === 'no' ? '✘' : ' ';
        console.log(`  ${mark} ${r.name} — ${r.detail}`);
    }
    const bad = results.filter((r) => r.verdict === 'no');
    console.log(
        bad.length === 0
            ? '\n✔ AdsPower 真实内核上,「工具自己的后台窗口」拓扑成立。'
            : `\n✘ 有 ${bad.length} 项未通过,拓扑二在 AdsPower 上需重新评估。`
    );
    console.log('全程零网络请求、未消耗任何 cookie;未调用 /browser/start 或 /browser/stop。');
    try {
        ws.close();
        server.close();
    } catch {
        /* ignore */
    }
    setTimeout(() => process.exit(0), 500);
}
