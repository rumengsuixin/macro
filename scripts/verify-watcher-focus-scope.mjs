// 决定「旁路监听」设计的关键待验项:能否**只给工具窗口**开焦点模拟,而不碰用户的页。
//
// 矛盾在于:
//   · 监听连接必须带 noDefaults —— 否则 Playwright 会污染用户页面(焦点/media/劫持下载)
//   · 但 noDefaults 是 **browser 级**的,它把焦点模拟对**所有** target 一并关掉,
//     包括我们自己那个 background:true 开的后台窗口 —— 后台窗口会被 Chrome 降级
//     (setTimeout/setInterval 降频、requestAnimationFrame 直接暂停),监听可靠性受影响。
//
// 而 Emulation.setFocusEmulationEnabled 是 **target 级**命令。所以设想:
//   用户的页   → 不发这条命令 → 保持干净
//   我们的窗口 → 单独发       → 不被降频
// 同一件事在回放场景是隐患,在监听场景可能正是解法。本脚本验证它是否成立。
//
// 判据(全部用裸 CDP 观察,不经 Playwright,避免观察者本身带来污染):
//   ① 后台工具窗口在 noDefaults 下确实被降频(否则整个问题不存在,后续无意义)
//   ② 对工具窗口单独开焦点模拟后,降频被解除
//   ③ 用户页**不因我们的操作而改变状态**(这是监听的底线)
//      注意判据的写法:不能拿「用户页 hasFocus 是否为 false」当污染指标 —— 用户窗口本来就是
//      活动标签页,hasFocus=true 是它的真实状态。污染的定义是「**因我们发命令而变化**」,
//      所以要比的是同一页在采样A与采样B之间的差值:全都不变 = 焦点模拟没有外溢。
//   ④ rAF 同样从暂停恢复(懒加载/渲染依赖它)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39981;
const CDP_PORT = 39982;
const SAMPLE_MS = 5000; // 采样窗口:够长才能把「降频到 1 次/秒」与「正常 100ms」拉开差距

// 页面自带计数器:定时器触发数 + rAF 触发数。二者是后台降级最直接的两个观测点。
const HTML = [
    '<!doctype html><meta charset="utf-8"><title>PAGETITLE</title>',
    '<script>',
    'window.__ticks=0;window.__raf=0;',
    'setInterval(function(){window.__ticks++},100);',
    '(function loop(){window.__raf++;requestAnimationFrame(loop)})();',
    'window.__reset=function(){window.__ticks=0;window.__raf=0};',
    '</script>',
].join('\n');

const server = http.createServer((req, res) => {
    const who = req.url.includes('tool') ? 'tool' : 'user';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(HTML.replace('PAGETITLE', who));
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + PORT;

const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-wf-'));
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
console.log('[采样] 每轮 ' + SAMPLE_MS + 'ms;100ms 定时器满速约 ' + SAMPLE_MS / 100 + ' 次\n');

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
const evalIn = async (sid, expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, sid);
    return r.result.value;
};

await new Promise((r) => setTimeout(r, 1500));
const tg = await send('Target.getTargets');
const userT = tg.targetInfos.find((t) => t.type === 'page' && t.url.includes('/user'));
const attU = await send('Target.attachToTarget', { targetId: userT.targetId, flatten: true });
const SU = attU.sessionId;
await send('Runtime.enable', {}, SU);

// ── 监听连接:必须带 noDefaults(这是前提,不是变量)────────────────────
const { chromium } = await import('playwright');
const pw = await chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT, { noDefaults: true });
await new Promise((r) => setTimeout(r, 1500));
console.log('已用 noDefaults 接管(监听连接的既定前提)\n');

// ── 开工具窗口:background:true,即「不抢前台」────────────────────────
const created = await send('Target.createTarget', {
    url: BASE + '/tool',
    newWindow: true,
    background: true,
});
await new Promise((r) => setTimeout(r, 2000));
const attT = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
const ST = attT.sessionId;
await send('Runtime.enable', {}, ST);

// 把系统前台还给用户窗口(只对用户页 activateTarget,不动工具窗口)。
await send('Target.activateTarget', { targetId: userT.targetId }).catch(() => {});

// ⚠ 这一步是本脚本可复现的关键。
// 首轮实测发现:降频与否取决于「Chrome 窗口在不在系统前台」这个脚本管不到的外部状态 ——
// 同一份代码跑两次,一次两页都降频(各 5 次),一次两页都不降(各 50 次),基线随机。
// 所以显式把工具窗口**最小化**,强制它进入不可见状态:既让基线稳定可复现,
// 也正好覆盖真实场景里最严苛的一种 —— 用户把浏览器整个最小化了,我们的监听还得继续跑。
const winInfo = await send('Browser.getWindowForTarget', { targetId: created.targetId });
await send('Browser.setWindowBounds', {
    windowId: winInfo.windowId,
    bounds: { windowState: 'minimized' },
}).catch(() => {});
// 用户窗口同样最小化:焦点模拟若外溢,用户页会从降频跳回满速 —— 只有它先处在降频状态,外溢才看得出来。
// 若用户页本就满速、有焦点,外溢了也毫无痕迹(实测「故意给用户页也开焦点模拟」照样判通过),
// 且它的快慢还随桌面前台忽上忽下(实测 21→5 被误判成污染)。
const userWin = await send('Browser.getWindowForTarget', { targetId: userT.targetId });
await send('Browser.setWindowBounds', {
    windowId: userWin.windowId,
    bounds: { windowState: 'minimized' },
}).catch(() => {});
await new Promise((r) => setTimeout(r, 1500));

async function sample(label) {
    await evalIn(ST, 'window.__reset()');
    await evalIn(SU, 'window.__reset()');
    await new Promise((r) => setTimeout(r, SAMPLE_MS));
    const t = JSON.parse(await evalIn(ST, 'JSON.stringify({ticks:window.__ticks,raf:window.__raf})'));
    const u = JSON.parse(
        await evalIn(SU, 'JSON.stringify({ticks:window.__ticks,raf:window.__raf,focus:document.hasFocus()})')
    );
    console.log(
        '  ' + label + '\n' +
            '    工具窗口:定时器 ' + t.ticks + ' 次,rAF ' + t.raf + ' 次\n' +
            '    用户页  :定时器 ' + u.ticks + ' 次,rAF ' + u.raf + ' 次,hasFocus=' + u.focus
    );
    return { tool: t, user: u };
}

console.log('【① 基线】noDefaults 下的后台工具窗口 —— 是否被降频?');
const before = await sample('采样A');

console.log('\n【②】只对工具窗口发 Emulation.setFocusEmulationEnabled({enabled:true})');
await send('Emulation.setFocusEmulationEnabled', { enabled: true }, ST);
await new Promise((r) => setTimeout(r, 800));
const after = await sample('采样B');

// ── 判定 ──────────────────────────────────────────────────────────────
const full = SAMPLE_MS / 100;
const wasThrottled = before.tool.ticks < full * 0.5; // 掉到一半以下即认定被降频
const recovered = after.tool.ticks >= full * 0.8;
const rafWasPaused = before.tool.raf === 0;
const rafRecovered = after.tool.raf > 0;
// 用户页的底线:发命令前后**状态不变**。
// 若焦点模拟外溢到用户页,它同样会解除降频(ticks 从个位数跳到满速),这是最灵敏的探针;
// hasFocus 一并比对,但比的是「有没有变」,而不是它等于什么。
// 只看「变好」这个方向:外溢的样子是确定的 —— 用户页变快、rAF 从暂停变在跑、hasFocus 从 false 变 true。
// 反方向(变慢、失焦)是桌面把用户窗挪到了后台,与焦点模拟外溢无关(实测 21→5 被误判过),
// 那属于「有没有遮挡用户窗」的问题,由 verify-watch-multi / verify-passive-watcher 负责。
const userTickDelta = after.user.ticks - before.user.ticks;
// rAF 比的是**档位**(暂停 / 在跑),不是精确相等:用户窗口若正是桌面前台,它的 rAF 本来就一直在跑,
// 两次采样差个一两帧是正常抖动 —— 拿严格相等去卡,会在「用户页压根没被碰」时报成污染(实测 300→301)。
// 真正的污染长什么样是明确的:从 0(暂停)跳到几百(在跑),那是换档,不是抖动。
const rafGear = (n) => (n === 0 ? '暂停' : '在跑');
const userClean =
    userTickDelta <= full * 0.2 && // 允许采样抖动,但不允许「降频→满速」这种量级跳变
    !(rafGear(before.user.raf) === '暂停' && rafGear(after.user.raf) === '在跑') &&
    !(before.user.focus === false && after.user.focus === true);

console.log('\n────────── 结论 ──────────');
console.log(
    '  ' + (wasThrottled ? '✔' : '·') + ' ① 后台工具窗口在 noDefaults 下确实被降频 —— ' +
        '定时器 ' + before.tool.ticks + '/' + full + ' 次' + (wasThrottled ? '(明显降频)' : '(没降,问题不存在)')
);
console.log(
    '  ' + (rafWasPaused ? '✔' : '·') + ' ①b rAF 是否被暂停 —— ' + before.tool.raf + ' 次' +
        (rafWasPaused ? '(完全暂停)' : '(仍在跑)')
);
console.log(
    '  ' + (recovered ? '✔' : '✘') + ' ② 单独开焦点模拟后降频解除 —— ' +
        '定时器 ' + after.tool.ticks + '/' + full + ' 次'
);
console.log(
    '  ' + (rafRecovered ? '✔' : '✘') + ' ②b rAF 恢复 —— ' + after.tool.raf + ' 次'
);
console.log(
    '  ' + (userClean ? '✔' : '✘') + ' ③ 焦点模拟没有外溢到用户页(用户页没变快、没开始渲染、没拿到焦点) —— ' +
        '定时器 ' + before.user.ticks + '→' + after.user.ticks +
        ',rAF ' + before.user.raf + '→' + after.user.raf +
        ',hasFocus ' + before.user.focus + '→' + after.user.focus
);
console.log(
    '      (用户页若被外溢,会和工具窗口一样从降频跳到满速 ' + full + ' 次;它没有跳,即未被波及)'
);

console.log('');
if (!wasThrottled) {
    console.log('· 前提不成立:后台窗口本来就没被降频,则无需这条命令,设计更简单。');
    console.log('  (注意本机测试页极轻量,真实站点未必如此;结论仅限本次观测。)');
} else if (recovered && userClean) {
    console.log('✔ 设想成立:焦点模拟是 target 级的,可以只给工具窗口开而不碰用户的页。');
    console.log('  → 监听设计确定为:noDefaults 接管(保护用户) + 只对自己的窗口开焦点模拟(保证可靠)。');
} else if (!recovered) {
    console.log('✘ 开了焦点模拟也没解除降频 —— 需另找办法(如缩短轮询间隔容忍降频、或不用 background)。');
} else {
    console.log('✘ 用户页被污染了 —— 该做法不可用于监听场景。');
}

await pw.close().catch(() => {});
await send('Target.closeTarget', { targetId: created.targetId }).catch(() => {});
ws.close();
try {
    proc.kill();
} catch {
    /* ignore */
}
server.close();
// 「前提不成立」(本就没被降频)不算失败;两种 ✘ 结论才算——监听设计依赖这条成立
const broken = wasThrottled && !(recovered && userClean);
setTimeout(() => process.exit(broken ? 1 : 0), 500);
