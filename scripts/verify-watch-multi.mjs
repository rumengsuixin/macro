// 旁路监听 · 多任务前置自检(端到端,需本机 Chrome)。
//
// 第 5 步「多任务」动手之前必须先钉死两件事,否则做出来的东西是建在没验过的地基上:
//
//   (一) 一条连接开**多扇**自己的窗,是不是每扇都能满速?
//        焦点模拟 `Emulation.setFocusEmulationEnabled` 是 target 级命令,单窗已实测有效
//        (verify-watcher-focus-scope),但「多个 target 同时开着焦点模拟」从没验过 ——
//        Chrome 完全可能只认一个「被聚焦」的 target,那样第二个任务就是慢速的哑巴。
//
//   (二) 监听连接(带 `noDefaults`)与回放连接(**不带**)同连一台浏览器,会不会互相污染?
//        `noDefaults` 是 **browser 级**参数,而焦点模拟是 **target 级**的。
//        开发计划.md 里这条写着「未验证,验证前不要同时开这两条路」——本脚本就是来了结它的。
//
// 判据(用户页一律用**裸 CDP** 观察,不经 Playwright,免得观察者自己带来污染):
//   ① 两扇监听窗是各自独立的 target,且各自是独立的浏览器窗口
//   ② / ③ 两扇窗**同时**都跑在满速(定时器不降频、rAF 不停摆)
//   ④ 开了两扇窗期间,用户页的可见性/焦点/降频档位一律不变
//   ⑤ 用户关掉其中一扇,另一扇照常工作(槽位互不牵连)
//   ⑥ 收尾只关我们自己的窗,用户页原样还在
//   ⑦ 回放式连接接进来后,监听窗口**仍然满速**(browser 级 noDefaults 的缺席没抹掉我们的焦点模拟)
//   ⑧ 回放式连接接进来后,监听照常出快照
//   ⑨ 回放连接的 pages() 里能看见监听窗口 —— 钉住「回放接管有可能挑中我们的窗」这条真实风险
//   ⑩ / ⑪ 监听窗口的下载仍被我们接走(落我们目录、不落用户目录)
//   ⑫ 回放连接断开后,监听不受影响(仍出快照、仍满速)
//   ⑬ 监听收尾后,用户页还在
//   ⑭ 监听收尾不损伤浏览器:还能再被回放式连接接管一次
// 另有两项**观察**(如实量化打印,不计入通过/失败):回放连接对用户页焦点的影响、
// 以及用户自己的下载在回放连接在场时去了哪 —— 那是回放侧的既有行为,与监听无关。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { WatchHost } from '../dist/core/watch-host.js';
import { WindowPool } from '../dist/core/window-pool.js';
import { PassiveWatcher } from '../dist/core/passive-watcher.js';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39983;
const CDP_PORT = 39984;
const SAMPLE_MS = 3000; // 采样窗口:满速约 30 次(100ms 定时器),降频约 3 次,差距足够拉开

const FILES = {
    watch: { name: '监听导出.csv', body: '列A,列B\n监听侧,1\n' },
    user: { name: '用户导出.csv', body: '列A,列B\n用户侧,2\n' },
};

// 页面自带计数器 + 一个可从外部触发的下载。计数器是「有没有被降级」最直接的观测点。
const COMMON = [
    '<script>',
    'window.__ticks=0;window.__raf=0;',
    'setInterval(function(){window.__ticks++},100);',
    '(function loop(){window.__raf++;requestAnimationFrame(loop)})();',
    'window.__reset=function(){window.__ticks=0;window.__raf=0};',
    'window.__dl=function(who){var a=document.createElement("a");',
    'a.href="/export?who="+who;a.download="";document.body.appendChild(a);a.click()};',
    '</script>',
].join('\n');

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
    if (u.pathname === '/bump') {
        counter++;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (u.pathname === '/watch') {
        const tag = u.searchParams.get('tag') || '?';
        res.end(
            '<!doctype html><meta charset="utf-8"><title>被监听页' + tag + '</title>' +
                '<div id="val">当前值:' + counter + '</div>' + COMMON
        );
        return;
    }
    res.end(
        '<!doctype html><meta charset="utf-8"><title>用户页</title>' +
            '<div id="mark">用户自己的内容</div>' + COMMON
    );
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + PORT;

const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-mt-udd-'));
const userDlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-mt-user-'));
const capDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'macro-mt-cap-')), 'files');
const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'macro-mt-out-')), 'watch.jsonl');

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
console.log('[采样] 每轮 ' + SAMPLE_MS + 'ms,满速约 ' + SAMPLE_MS / 100 + ' 次定时器\n');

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
const evalIn = async (sid, expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, sid);
    return r.result.value;
};
const attach = async (targetId) => {
    const a = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, a.sessionId);
    return a.sessionId;
};
const findTarget = async (frag) => {
    const t = await send('Target.getTargets');
    return t.targetInfos.find((x) => x.type === 'page' && x.url.includes(frag));
};
// 一次采样:重置计数 → 等 SAMPLE_MS → 读回。多页**同时**采,才是「同时都满速」的证据
const sample = async (sids) => {
    for (const s of sids) {
        await evalIn(s, 'window.__reset&&window.__reset()');
    }
    await new Promise((r) => setTimeout(r, SAMPLE_MS));
    const out = [];
    for (const s of sids) {
        out.push(
            await evalIn(
                s,
                'JSON.stringify({ticks:window.__ticks,raf:window.__raf,' +
                    'vis:document.visibilityState,focus:document.hasFocus(),url:location.href})'
            )
        );
    }
    return out.map((j) => JSON.parse(j));
};
const FULL = Math.round((SAMPLE_MS / 100) * 0.6); // 满速判据:拿到六成以上就算没被降频
// 用户页的每次采样前,都先把他的窗口摆回前台。
// 前提是「用户正在用这扇窗」——不这么做,采样结果里混进的是「桌面前台跑去了终端」这种
// 与被测代码无关的漂移(实测:基线 visible,隔十几秒再采就变 hidden,而那时我们什么也没干)。
const activateUser = async () => {
    const w = await send('Browser.getWindowForTarget', { targetId: userT.targetId });
    await send('Browser.setWindowBounds', {
        windowId: w.windowId,
        bounds: { windowState: 'normal' },
    }).catch(() => {});
    await send('Target.activateTarget', { targetId: userT.targetId }).catch(() => {});
    await new Promise((r) => setTimeout(r, 600));
};
const isFull = (s) => s.ticks >= FULL && s.raf > 0;
const gear = (s) => (isFull(s) ? '满速' : '降频');

await new Promise((r) => setTimeout(r, 1500));
// 把「用户的下载目录」指到临时目录 —— 这代表用户本来的默认行为
await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: userDlDir });
const userT = await findTarget('/user');
const SU = await attach(userT.targetId);

let pass = 0;
let fail = 0;
const check = (ok, label, extra) => {
    console.log('  ' + (ok ? '✔' : '✘') + ' ' + label + (extra ? ' —— ' + extra : ''));
    if (ok) pass++;
    else fail++;
};
const note = (label, extra) => console.log('  · 〔观察〕' + label + (extra ? ' —— ' + extra : ''));
const lsDir = (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []);
const waitFile = async (dir, pred, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const hit = lsDir(dir).find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 250));
    }
    return null;
};

const external = {
    provider: 'manual',
    endpoint: 'http://127.0.0.1:' + CDP_PORT,
    apiBase: '',
    profileId: '',
    apiKey: '',
    closeOnFinish: true,
};

// 用户页的对照基线:我们还没开任何窗口之前,它本来是什么档位
await activateUser();
const [userBase] = await sample([SU]);
console.log(
    '[基线] 用户页 ' + gear(userBase) + '(ticks ' + userBase.ticks + '/rAF ' + userBase.raf +
        ',可见性 ' + userBase.vis + ',焦点 ' + userBase.focus + ')\n'
);

// ══ 【一】一条连接开两扇窗 ════════════════════════════════════════════
console.log('【一】一条监听连接同时开两扇自己的窗');
const host = new WatchHost({ external });
await host.connect();
const pool = new WindowPool(host);
const leaseA = await pool.acquire({ key: 'A', url: BASE + '/watch?tag=A', allowRecycle: false });
const leaseB = await pool.acquire({ key: 'B', url: BASE + '/watch?tag=B', allowRecycle: false });
await new Promise((r) => setTimeout(r, 1200));

const tA = await findTarget('tag=A');
const tB = await findTarget('tag=B');
const SA = await attach(tA.targetId);
const SB = await attach(tB.targetId);
const winA = await send('Browser.getWindowForTarget', { targetId: tA.targetId });
const winB = await send('Browser.getWindowForTarget', { targetId: tB.targetId });
check(
    tA.targetId !== tB.targetId && winA.windowId !== winB.windowId,
    '① 两扇窗是各自独立的 target 与浏览器窗口',
    '窗口 ' + winA.windowId + ' / ' + winB.windowId
);

// 把系统前台还给用户窗口 —— 我们那两扇窗的满速必须来自焦点模拟,而不是「它恰好是活动窗口」
await activateUser();

const [sa, sb, su1] = await sample([SA, SB, SU]);
check(isFull(sa), '② 第一扇窗满速', 'ticks ' + sa.ticks + '/rAF ' + sa.raf);
check(isFull(sb), '③ 第二扇窗同时也满速', 'ticks ' + sb.ticks + '/rAF ' + sb.raf);
// 对照本身就已经 hidden/降频时,这台机器此刻的桌面状态根本承载不了「有没有被我们遮挡」这条判据
// (远程桌面、窗口被别的程序压住都会这样)。如实跳过,而不是记一笔假失败。
if (userBase.vis === 'visible' && isFull(userBase)) {
    // 焦点同理:基线时用户窗就没拿到系统前台(新起的 Chrome 常被 Windows 防抢焦点机制拦下,
    // 那时我们还一行没跑),「我们有没有抢走焦点」这一问就无从判起,焦点不参与比较、只记参考值。
    const focusComparable = userBase.focus === true;
    check(
        su1.vis === userBase.vis &&
            (!focusComparable || su1.focus === userBase.focus) &&
            gear(su1) === gear(userBase),
        '④ 开着两扇监听窗期间,用户页的可见性/焦点/档位一律没变',
        '可见性 ' + userBase.vis + ' → ' + su1.vis + ',焦点 ' + userBase.focus + ' → ' + su1.focus +
            (focusComparable ? '' : '(基线时用户窗不在系统前台,焦点不计入)') +
            ',' + gear(userBase) + ' → ' + gear(su1) + '(ticks ' + userBase.ticks + ' → ' + su1.ticks + ')'
    );
} else {
    console.log(
        '  ⊘ ④ 跳过 —— 对照采样里用户页就已经是 ' + userBase.vis + '、定时器仅 ' + userBase.ticks +
            ' 次,即「没有监听也这样」,这台机器此刻测不了遮挡。'
    );
    console.log(
        '     参考值(不计入结论):可见性 ' + userBase.vis + ' → ' + su1.vis + ',定时器 ' +
            userBase.ticks + ' → ' + su1.ticks
    );
}

// ⑤ 用户随手关掉其中一扇
leaseA.release();
await send('Target.closeTarget', { targetId: tA.targetId });
await new Promise((r) => setTimeout(r, 800));
await fetch(BASE + '/bump');
await leaseB.window.page.goto(BASE + '/watch?tag=B', { waitUntil: 'domcontentloaded' });
const valB = await leaseB.window.page.textContent('#val');
check(
    pool.inspect('A') === 'closed-active' && pool.inspect('B') === 'alive' && valB.includes('2'),
    '⑤ 关掉一扇不牵连另一扇:另一扇照常导航取数',
    'A=' + pool.inspect('A') + ',B=' + pool.inspect('B') + ',B 取到「' + valB + '」'
);

leaseB.release();
await pool.closeAll();
await host.close();
await new Promise((r) => setTimeout(r, 800));
const leftover = await findTarget('/watch');
const userStill = await findTarget('/user');
check(
    !leftover && !!userStill,
    '⑥ 收尾只关我们自己的窗,用户页原样还在',
    leftover ? '残留 ' + leftover.url : '无残留'
);

// ══ 【二】监听连接与回放连接同连一台浏览器 ══════════════════════════
console.log('\n【二】监听连接(noDefaults)与回放连接(不带)同连一台浏览器');
const snaps = [];
const downloads = [];
const errors = [];
const watcher = new PassiveWatcher({
    external,
    url: BASE + '/watch?tag=W',
    extract: { mode: 'single', fields: [{ name: '值', selector: '#val', type: 'text' }] },
    intervalMs: 2000,
    // 这里刻意用 none 而不是 reload:本段测的是「监听窗口有没有被降频」,
    // 而每 2 秒重载一次页面会把页内计数器清零 —— 采样窗口里只剩不到一个间隔的计数,
    // 满速也会被读成降频(实测 30 → 14)。测速度就不能让被测对象一直重新开始计数。
    refresh: 'none',
    outFile,
    download: { urlPattern: '*export*', dir: capDir },
    onSnapshot: (s) => snaps.push(s),
    onDownload: (d) => downloads.push(d),
    onError: (e) => errors.push(e),
});
await watcher.start();
await new Promise((r) => setTimeout(r, 2500));
const tW = await findTarget('tag=W');
if (!tW) {
    console.error('没找到监听窗口的 target,自检无法继续');
    process.exit(1);
}
const SW = await attach(tW.targetId);
await activateUser();
const [swBase, suBase2] = await sample([SW, SU]);
console.log(
    '  [基线] 监听窗 ' + gear(swBase) + '(ticks ' + swBase.ticks + '),快照 ' + snaps.length + ' 条'
);

// 回放式连接:**完全复刻** macro-runner 的 connectExternalBrowser —— 不带 noDefaults、取默认 context
const { chromium } = await import('playwright');
const replay = await chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT);
const rctx = replay.contexts()[0];
await new Promise((r) => setTimeout(r, 1000));
const rUrls = rctx.pages().map((p) => p.url());
check(
    rUrls.some((u) => u.includes('tag=W')),
    '⑨ 回放连接看得见监听窗口(故回放接管必须避开它)',
    '回放侧 pages():' + rUrls.join(' | ')
);
// 回放侧照它原本的做法挑一个现有网页(只读,不导航 —— 本条测的是「连接本身」的影响)
const rPage = rctx.pages().find((p) => p.url().startsWith('http'));
// 挑中谁**取决于 pages() 的顺序,并不稳定** —— 两次实测分别挑到了用户页和监听窗口。
// 这正是第 5 步要处理的风险:回放接管必须显式排除我们自己开的窗,不能靠运气。
note(
    '回放接管会挑中的那一页(顺序不稳定,两次实测各挑到过一次)',
    rPage ? rPage.url() : '(没有可用页面)'
);

const snapsBefore = snaps.length;
const [swAfter, suAfter] = await sample([SW, SU]);
check(
    isFull(swAfter),
    '⑦ 回放连接接入后,监听窗口仍然满速',
    'ticks ' + swAfter.ticks + '/rAF ' + swAfter.raf + '(基线 ' + swBase.ticks + ')'
);
check(snaps.length > snapsBefore, '⑧ 监听照常出快照', snapsBefore + ' → ' + snaps.length + ' 条');
note(
    '回放连接对用户页的影响',
    '焦点 ' + suBase2.focus + ' → ' + suAfter.focus + ',可见性 ' + suBase2.vis + ' → ' +
        suAfter.vis + ',档位 ' + gear(suBase2) + ' → ' + gear(suAfter)
);

// ⑩⑪ 两条连接并存时,监听窗口的下载还归不归我们
const dlBefore = downloads.length;
await send('Runtime.evaluate', { expression: 'window.__dl("watch")' }, SW);
const got = await waitFile(capDir, (f) => f.includes('监听导出'));
check(
    !!got &&
        fs.readFileSync(path.join(capDir, got), 'utf-8') === FILES.watch.body &&
        downloads.length > dlBefore,
    '⑩ 监听窗口的下载仍被我们完整接走',
    got ? got : '捕获目录里没出现'
);
// 目录里可能另有一个 downloads.htm.crdownload:那是 Chrome 自己在拉扩展/组件(内容是 CRX),
// 因为我们把下载目录指到了这里才看得见,与监听无关。判据只认「我们那个文件在不在」。
check(
    !lsDir(userDlDir).some((f) => f.includes('监听导出')),
    '⑪ 这个文件没落进用户的下载目录',
    '用户目录:' + (lsDir(userDlDir).join(',') || '(空)')
);
// 用户自己的下载:回放连接在场时会被它按浏览器级设置接管(回放侧既有行为,与监听无关)
await send('Runtime.evaluate', { expression: 'window.__dl("user")' }, SU);
const userGot = await waitFile(
    userDlDir,
    (f) => f.includes('用户导出') && !f.endsWith('.crdownload'),
    5000
);
note(
    '回放连接在场时,用户自己的下载',
    userGot ? '照常落进用户目录(' + userGot + ')' : '没落进用户目录(被回放连接接管了)'
);

// ⑫ 拆回放连接,监听不受影响
await replay.close();
await new Promise((r) => setTimeout(r, 1500));
const snapsBefore2 = snaps.length;
const [swEnd] = await sample([SW, SU]);
check(
    snaps.length > snapsBefore2 && isFull(swEnd),
    '⑫ 回放连接断开后,监听仍在跑且仍满速',
    snapsBefore2 + ' → ' + snaps.length + ' 条,ticks ' + swEnd.ticks
);

// ⑬⑭ 监听收尾
await watcher.stop();
await new Promise((r) => setTimeout(r, 1000));
const leftover2 = await findTarget('tag=W');
const userStill2 = await findTarget('/user');
check(
    !leftover2 && !!userStill2,
    '⑬ 监听收尾只关自己的窗,用户页还在',
    leftover2 ? '残留 ' + leftover2.url : '无残留'
);
let reconnected = false;
try {
    const again = await chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT);
    reconnected = again.contexts()[0].pages().some((p) => p.url().includes('/user'));
    await again.close();
} catch {
    reconnected = false;
}
check(reconnected, '⑭ 监听收尾没损伤浏览器,还能再被回放式连接接管一次');
check(errors.length === 0, '⑮ 全程没有报错', errors.join(' / ') || '无');

console.log('\n────────── 结论 ──────────');
console.log('  通过 ' + pass + ' 项,失败 ' + fail + ' 项');
console.log(
    fail === 0
        ? '✔ 多扇窗各自满速,监听连接与回放连接互不污染 —— 多任务的地基成立。'
        : '✘ 有判据没过,第 5 步动手前必须先解决。'
);

try {
    proc.kill();
} catch {}
server.close();
try {
    ws.close();
} catch {}
process.exit(fail === 0 ? 0 : 1);
