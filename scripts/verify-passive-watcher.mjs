// 旁路监听端到端自检:监听跑起来的同时,**用户那边必须纹丝不动**。
//
// 用自起的 Chrome 冒充「用户正在用的外部浏览器」(走 manual provider),零商业软件依赖。
// 用户页有自己的定时器计数与内容,监听页的数据可由服务端 /bump 改变,于是变化检测可精确制造。
//
// 断言分两组 —— 「监听有没有用」和「用户有没有被打扰」,后者才是这个功能的成立条件:
//   A. 功能
//     ① 能开出窗口并取得基线数据
//     ② 数据变化能被检出(且没变化时不误报)
//     ③ 变化记录按 JSONL 落盘
//   B. 无感(任何一条不过,这个功能就不该存在)
//     ④ 监听窗口是**独立窗口**,不是插在用户窗口里的标签页(比 windowId)
//     ⑤ 用户页全程 URL 不变、内容不变 —— 没被导航、没被改写
//     ⑥ 用户页的降频状态不变 —— 我们给自己开的焦点模拟没有外溢
//     ⑦ stop() 后:我们的窗口没了、**用户的页还在**、浏览器**还活着**
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { PassiveWatcher } from '../dist/core/passive-watcher.js';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39991;
const CDP_PORT = 39992;

let counter = 1;
let loggedOut = false;
const server = http.createServer((req, res) => {
    if (req.url.startsWith('/bump')) {
        counter++;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok ' + counter);
        return;
    }
    if (req.url.startsWith('/kick')) {
        loggedOut = req.url.includes('=1');
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        return;
    }
    // 登录态失效的真实形态:目标页被 302 踢到登录页,于是采到 0 行
    if (req.url.startsWith('/watch') && loggedOut) {
        res.writeHead(302, { location: '/login' });
        res.end();
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url.startsWith('/login')) {
        res.end('<!doctype html><meta charset="utf-8"><title>请登录</title><div id="tip">请先登录</div>');
        return;
    }
    if (req.url.startsWith('/watch')) {
        res.end(
            '<!doctype html><meta charset="utf-8"><title>被监听页</title>' +
                '<div id="val">当前值:' + counter + '</div>'
        );
        return;
    }
    // 用户页:带定时器/rAF 计数(用于探测降频是否被外溢)与一个固定内容标记
    res.end(
        '<!doctype html><meta charset="utf-8"><title>用户页</title>' +
            '<div id="mark">用户自己的内容</div>' +
            '<script>window.__t=0;window.__r=0;' +
            'setInterval(function(){window.__t++},100);' +
            '(function l(){window.__r++;requestAnimationFrame(l)})();' +
            'window.__reset=function(){window.__t=0;window.__r=0};</script>'
    );
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + PORT;

const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-pw-'));
const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'macro-watchout-')), 'watch.jsonl');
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
console.log('[环境] ' + ver.Browser + '(冒充「用户正在用的外部浏览器」)\n');

// ── 裸 CDP 观察者:独立于被测代码,避免用被测对象证明被测对象 ──────────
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

await new Promise((r) => setTimeout(r, 1500));
const t0 = await send('Target.getTargets');
const userT = t0.targetInfos.find((t) => t.type === 'page' && t.url.includes('/user'));
const attU = await send('Target.attachToTarget', { targetId: userT.targetId, flatten: true });
const SU = attU.sessionId;
await send('Runtime.enable', {}, SU);
const userWin = await send('Browser.getWindowForTarget', { targetId: userT.targetId });

const readUser = async () => {
    const r = await send(
        'Runtime.evaluate',
        {
            expression:
                'JSON.stringify({url:location.href,mark:(document.getElementById("mark")||{}).textContent||"",' +
                't:window.__t,r:window.__r,vis:document.visibilityState,focus:document.hasFocus()})',
            returnByValue: true,
        },
        SU
    );
    return JSON.parse(r.result.value);
};
const sampleUser = async (ms) => {
    await send('Runtime.evaluate', { expression: 'window.__reset()' }, SU);
    await new Promise((r) => setTimeout(r, ms));
    return readUser();
};

let pass = 0;
let fail = 0;
const check = (ok, label, extra) => {
    console.log('  ' + (ok ? '✔' : '✘') + ' ' + label + (extra ? ' —— ' + extra : ''));
    if (ok) pass++;
    else fail++;
};

console.log('【基线】监听启动前,先记录用户页的状态');
const userFirst = await sampleUser(3000);
console.log(
    '  首采:定时器 ' + userFirst.t + ' 次,rAF ' + userFirst.r + ' 次,visibility=' + userFirst.vis
);
// **对照采样**:仍然什么都没启动,只是再等一轮。
// 这一步是实测逼出来的:Chrome 刚启动那一瞬是系统前台,首采必然 visible;
// 等桌面焦点回到别的程序(终端、远程桌面断开等),用户页会**自己**变 hidden 并降频。
// 拿首采当基准,就会把桌面的事算到监听头上(实测「30 → 3」的假失败正是这么来的)。
// 所以比较基准取对照采样;若对照本身已经 hidden,说明本机桌面此刻根本承载不了这条判据,如实跳过。
const userBefore = await sampleUser(3000);
console.log(
    '  对照(仍未启动监听):定时器 ' + userBefore.t + ' 次,rAF ' + userBefore.r + ' 次,visibility=' +
        userBefore.vis + '\n'
);
const occlusionTestable = userBefore.vis === 'visible' && userBefore.t >= 15;

// ── 启动监听 ──────────────────────────────────────────────────────────
const snaps = [];
const changes = [];
const errors = [];
const watcher = new PassiveWatcher({
    external: {
        provider: 'manual',
        endpoint: 'http://127.0.0.1:' + CDP_PORT,
        apiBase: '',
        profileId: '',
        apiKey: '',
        closeOnFinish: true, // 故意开着:接管场景下它不该有任何效果
    },
    url: BASE + '/watch',
    extract: { mode: 'single', fields: [{ name: '值', selector: '#val', type: 'text' }] },
    intervalMs: 1500,
    refresh: 'reload',
    outFile,
    onSnapshot: (s) => snaps.push(s),
    onChange: (c) => changes.push(c),
    onError: (e) => errors.push(e),
});

console.log('【A 功能】启动监听');
await watcher.start();
await new Promise((r) => setTimeout(r, 4000));
check(snaps.length > 0, '① 取得基线数据', snaps.length ? JSON.stringify(snaps[0].rows) : '无');
check(changes.length === 0, '①b 数据没变时不误报变化', '变化 ' + changes.length + ' 次');

// ── 制造一次真实的数据变化 ────────────────────────────────────────────
console.log('\n【A 功能】服务端改数据(/bump),看能否检出');
await fetch(BASE + '/bump');
await new Promise((r) => setTimeout(r, 5000));
check(changes.length >= 1, '② 数据变化被检出', changes.length ? JSON.stringify(changes[0].rows) : '未检出');

const lines = fs.existsSync(outFile)
    ? fs.readFileSync(outFile, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
check(
    lines.some((l) => l.kind === 'baseline') && lines.some((l) => l.kind === 'change'),
    '③ 变化记录按 JSONL 落盘',
    lines.map((l) => l.kind).join(' → ') || '(空)'
);

// ── B 组:用户有没有被打扰 ────────────────────────────────────────────
console.log('\n【B 无感】监听运行期间,用户那边发生了什么');
const t1 = await send('Target.getTargets');
const watchT = t1.targetInfos.find((t) => t.type === 'page' && t.url.includes('/watch'));
if (watchT) {
    const watchWin = await send('Browser.getWindowForTarget', { targetId: watchT.targetId });
    check(
        watchWin.windowId !== userWin.windowId,
        '④ 监听窗口是独立窗口,没插进用户的窗口',
        '用户窗口 ' + userWin.windowId + ' / 监听窗口 ' + watchWin.windowId
    );
} else {
    check(false, '④ 找不到监听窗口');
}

const userDuring = await sampleUser(3000);
check(userDuring.url === userBefore.url, '⑤ 用户页 URL 未被导航', userBefore.url + ' → ' + userDuring.url);
check(userDuring.mark === userBefore.mark, '⑤b 用户页内容未被改写', JSON.stringify(userDuring.mark));
// 这条判据双向都要防,两个方向都实测踩到过:
//   · 变快 —— 我们给自己开的焦点模拟外溢到了用户页
//   · 变慢 —— 我们新开的窗口盖住了用户窗口,浏览器把它当遮挡页降频(实测 30 → 3 次)
// 所以比的是「有没有量级跳变」,不是「等于几」。
// 同时报 visibilityState:它是「有没有被我们的窗口盖住」的直接证据,
// 只看 tick 数会把「Chrome 整个窗口被别的程序挡住」误算到我们头上。
const jump = Math.abs(userDuring.t - userBefore.t) > 15;
if (!occlusionTestable) {
    // 不算通过也不算失败:环境不成立时给出「通过」是自欺,给出「失败」是诬告。
    console.log(
        '  ⊘ ⑥/⑥c 跳过 —— 对照采样里用户页就已经是 ' + userBefore.vis + '、定时器仅 ' + userBefore.t +
            ' 次,即「没有监听也这样」。这台机器此刻的桌面状态(窗口被别的程序遮挡/远程桌面已断开)' +
            '让这条判据失去区分力;想拿到强证据,请让 Chrome 窗口留在前台可见再跑一次。'
    );
    console.log('     参考值(不计入结论):定时器 ' + userBefore.t + ' → ' + userDuring.t + ' 次,visibility ' +
        userBefore.vis + ' → ' + userDuring.vis);
} else {
    check(
        !jump,
        '⑥ 用户页运行速度未被我们改变(不加速也不拖慢)',
        '定时器 ' + userBefore.t + ' → ' + userDuring.t + ' 次;visibility ' + userBefore.vis + ' → ' + userDuring.vis
    );
    check(
        userDuring.vis === userBefore.vis,
        '⑥c 用户页可见性未被我们的窗口改变',
        userBefore.vis + ' → ' + userDuring.vis
    );
}
check(errors.length === 0, '⑥b 监听过程无错误', errors.length ? errors[0].slice(0, 60) : '无');

// ── 收尾 ──────────────────────────────────────────────────────────────
console.log('\n【B 无感】停止监听');
await watcher.stop();
await new Promise((r) => setTimeout(r, 2000));
const t2 = await send('Target.getTargets');
const watchGone = !t2.targetInfos.some((t) => t.type === 'page' && t.url.includes('/watch'));
const userAlive = t2.targetInfos.some((t) => t.targetId === userT.targetId);
check(watchGone, '⑦ 监听窗口已关闭');
check(userAlive, '⑦b 用户的页面仍然存在');
let browserAlive = false;
try {
    const v = await (await fetch('http://127.0.0.1:' + CDP_PORT + '/json/version')).json();
    browserAlive = !!v.Browser;
} catch {
    browserAlive = false;
}
check(browserAlive, '⑦c 用户的浏览器仍然活着(closeOnFinish=true 也没关掉它)');
const userAfter = await readUser();
check(userAfter.url === userBefore.url, '⑦d 收尾后用户页依旧原封不动', userAfter.url);

// ── ⑨ 跑着跑着登录态失效 ──────────────────────────────────────────────
// 这是长跑任务的常态。页面被踢到登录页后采到 0 行,而「0 行」和「数据真的空了」
// 在指纹上完全一样 —— 不提醒的话,用户会对着一屏「无变化」以为一切正常。
console.log('\n【异常】跑着跑着登录态失效(目标页被踢到登录页)');
const errors9 = [];
const snaps9 = [];
const watcher9 = new PassiveWatcher({
    external: {
        provider: 'manual',
        endpoint: 'http://127.0.0.1:' + CDP_PORT,
        apiBase: '',
        profileId: '',
        apiKey: '',
        closeOnFinish: false,
    },
    url: BASE + '/watch',
    extract: { mode: 'single', fields: [{ name: '值', selector: '#val', type: 'text' }] },
    intervalMs: 1200,
    refresh: 'reload',
    onSnapshot: (x) => snaps9.push(x),
    onError: (e) => errors9.push(e),
});
await watcher9.start();
await new Promise((r) => setTimeout(r, 2000));
await fetch(BASE + '/kick?on=1');
await new Promise((r) => setTimeout(r, 4000));
check(
    errors9.some((e) => e.includes('登录态失效')),
    '⑨ 登录态失效被指出来(而不是静静地采 0 行)',
    errors9[0] ? errors9[0].slice(0, 50) : '一条提醒都没有'
);
const warnCount = errors9.filter((e) => e.includes('登录态失效')).length;
check(warnCount === 1, '⑨b 只提醒一次,不每轮刷屏', '提醒 ' + warnCount + ' 次');
check(watcher9.getStatus().running, '⑨c 监听没有因此停掉(用户可能马上就重新登录)');

// 用户回到浏览器重新登录 → 下一轮应当自己恢复,不需要重开监听
await fetch(BASE + '/kick?on=0');
const before9 = snaps9.length;
await new Promise((r) => setTimeout(r, 4000));
const recovered = snaps9.slice(before9).some((x) => (x.rows[0] || {})['值'] || '');
check(recovered, '⑨d 重新登录后自动恢复采集,无需重开监听', '恢复后新快照 ' + (snaps9.length - before9) + ' 次');
await watcher9.stop();

// ── ⑧ 用户中途把整个浏览器关掉 ────────────────────────────────────────
// 放在最后做,因为它会毁掉这个 Chrome。不处理这条的话,浏览器一没,
// 后面每一轮都会抛同一个连接错误一直刷,直到用户自己发现并点停止。
console.log('\n【B 无感】用户中途关掉整个浏览器');
const errors2 = [];
const watcher2 = new PassiveWatcher({
    external: {
        provider: 'manual',
        endpoint: 'http://127.0.0.1:' + CDP_PORT,
        apiBase: '',
        profileId: '',
        apiKey: '',
        closeOnFinish: false,
    },
    url: BASE + '/watch',
    extract: { mode: 'single', fields: [{ name: '值', selector: '#val', type: 'text' }] },
    intervalMs: 1000,
    refresh: 'reload',
    onError: (e) => errors2.push(e),
});
await watcher2.start();
await new Promise((r) => setTimeout(r, 2000));
check(watcher2.getStatus().running, '⑧ 第二个监听已跑起来(准备拔插头)');
try {
    proc.kill();
} catch {
    /* ignore */
}
await new Promise((r) => setTimeout(r, 4000));
check(!watcher2.getStatus().running, '⑧b 浏览器一没,监听自己收尾(不再空转刷错)');
check(
    errors2.some((e) => e.includes('连接已断开')),
    '⑧c 给出了「连接已断开」的中文说明',
    errors2[0] ? errors2[0].slice(0, 40) : '(无)'
);

console.log('\n────────── 结论 ──────────');
console.log('  通过 ' + pass + ' 项,失败 ' + fail + ' 项');
if (fail === 0) {
    console.log('✔ 旁路监听成立:数据照采,用户那边全程零干扰。');
} else {
    console.log('✘ 有断言未通过,见上。');
}

ws.close();
try {
    proc.kill();
} catch {
    /* ignore */
}
server.close();
setTimeout(() => process.exit(fail === 0 ? 0 : 1), 500);
