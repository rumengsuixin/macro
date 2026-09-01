// 旁路监听 · 窗口池自检:窗口是**租来的**,收窗与重建都不能让任务丢数据。
//
// 分两场,各证各的:
//   【离线】用假窗口注入 opener,把策略钉死 —— 借还计数、三态判据、Belady 置换、
//           四个坑(在租 / 忙 / 不可回收 / 关窗语义)。不依赖浏览器,秒级跑完。
//   【在线】用自起的 Chrome 冒充「用户正在用的浏览器」,证明策略在**真页面**上成立 ——
//           空转往返采得到数据、挂了 beforeunload 的页面照样收得掉(accept 而非 dismiss)、
//           用户关掉空转窗口只让槽位失效、收尾只关我们自己的窗。
//
// 为什么 Belady 那条要专门构造:LRU 与 Belady 只有在「最久没用的」和「下次到点最远的」
// 不是同一个时才分得出高下。断言里两者被刻意分开,淘汰错人就会当场失败。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WindowPool } from '../dist/core/window-pool.js';
import { WatchHost } from '../dist/core/watch-host.js';

let pass = 0;
let fail = 0;
const check = (ok, label, extra) => {
    console.log('  ' + (ok ? '✔' : '✘') + ' ' + label + (extra ? ' —— ' + extra : ''));
    if (ok) pass++;
    else fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ══════════════════════════════════════════════════════════════════════
// 【离线】假窗口:只实现窗口池真正用到的那几个动作
// ══════════════════════════════════════════════════════════════════════
const opened = [];
const closed = [];
class FakeWindow {
    constructor(url) {
        this.url0 = url;
        this._url = url;
        this._closed = false;
        this.session = { send: async () => ({}) };
        this.page = {
            url: () => this._url,
            on: () => undefined,
            waitForLoadState: async () => undefined,
            goto: async (u) => {
                this._url = u;
            },
        };
    }
    isClosed() {
        return this._closed;
    }
    async close() {
        this._closed = true;
        closed.push(this.url0);
    }
}
const fakeOpener = async (_host, url) => {
    const w = new FakeWindow(url);
    opened.push(w);
    return w;
};
// 阈值系数取 0 = 阈值恒等于地板,判据因此完全确定,不受本机开窗快慢影响
const offlineOpts = (extra = {}) => ({
    idleFactor: 0,
    releaseFactor: 0,
    minIdleGapMs: 50,
    minReleaseGapMs: 500,
    opener: fakeOpener,
    ...extra,
});
const HOST = {}; // 假 opener 不看 host

console.log('【离线】借还与三态判据');
{
    const pool = new WindowPool(HOST, offlineOpts());
    let due = Date.now() + 10; // 马上就要用
    let creates = 0;
    const req = {
        key: 'a',
        url: 'http://x/watch',
        allowRecycle: true,
        nextDueAt: () => due,
        onCreate: async () => {
            creates++;
        },
    };
    const l1 = await pool.acquire(req);
    check(
        opened.length === 1 && creates === 1 && l1.mustNavigate === false,
        '① 首次借窗:新建一扇、调了装配钩子,且不必再导航(窗口本来就开在目标地址上)',
        '新建 ' + opened.length + ' 扇'
    );
    check(pool.stats().leased === 1, '① b 在租计数为 1');

    l1.release();
    l1.release(); // 重复还窗
    check(pool.stats().leased === 0, '② 还窗幂等:重复调用没把引用计数扣穿');

    await pool.reclaim();
    check(
        pool.inspect('a') === 'alive' && pool.stats().active === 1,
        '③ 马上又要用时保持活跃(间隔短就 blank,内存来不及归还,还白丢了「点开看看」)',
        JSON.stringify(pool.stats())
    );

    due = Date.now() + 100; // 50ms ≤ gap < 500ms:该空转,还不该关
    await pool.reclaim();
    const win = opened[0];
    check(
        pool.stats().idle === 1 && win.page.url() === 'about:blank' && !win.isClosed(),
        '④ 闲得够久 → 降空转(页面内存归还,窗口还在)',
        '当前地址 ' + win.page.url()
    );

    const l2 = await pool.acquire(req);
    check(
        l2.mustNavigate === true && opened.length === 1,
        '⑤ 从空转唤回:同一扇窗复用,但这一轮必须先导航(否则对着空白页采到 0 行)',
        '新建总数 ' + opened.length
    );
    l2.release();

    due = Date.now() + 5000; // ≥ 500ms:该真的关掉
    await pool.reclaim();
    check(
        pool.inspect('a') === 'none' && win.isClosed(),
        '⑥ 闲得非常久 → 整扇关掉(任务栏图标也一并消失)'
    );

    const l3 = await pool.acquire(req);
    check(
        opened.length === 2 && creates === 2,
        '⑦ 关掉之后再借会重建,并**重新跑一次装配钩子**(下载捕获挂在 per-target 会话上,漏了就再也抓不到)',
        '新建 ' + opened.length + ' 扇 / 装配 ' + creates + ' 次'
    );
    l3.release();
    await pool.closeAll();
    check(pool.stats().total === 0, '⑧ closeAll 关掉我们自己的全部窗口');
}

console.log('\n【离线】四个坑:在租 / 忙 / 不可回收 / 用户关窗');
{
    const pool = new WindowPool(HOST, offlineOpts());
    const far = () => Date.now() + 100000; // 远得该被回收
    const lease = await pool.acquire({ key: 'busyless', url: 'u1', allowRecycle: true, nextDueAt: far });
    await pool.reclaim();
    check(pool.inspect('busyless') === 'alive', '⑨ 在租的窗口一律不动(哪怕闲置判据说该收)');
    lease.release();
    await pool.reclaim();
    check(pool.inspect('busyless') === 'none', '⑨ b 还回来之后才收');

    let busy = true;
    const l2 = await pool.acquire({
        key: 'busy',
        url: 'u2',
        allowRecycle: true,
        nextDueAt: far,
        busy: () => busy,
    });
    l2.release();
    await pool.reclaim();
    check(
        pool.inspect('busy') === 'alive',
        '⑩ 下载还有字节没落完盘时不收窗口(收了文件会残,而且残得不报错)'
    );
    busy = false;
    await pool.reclaim();
    check(pool.inspect('busy') === 'none', '⑩ b 下载落完了才收');

    const l3 = await pool.acquire({ key: 'keep', url: 'u3', allowRecycle: false, nextDueAt: far });
    l3.release();
    await pool.reclaim();
    check(
        pool.inspect('keep') === 'alive',
        '⑪ 标了「不可回收」的任务绝不收(累积型/推送型页面重建 = 静默丢数据)'
    );

    // 判断不了忙不忙时按「忙」处理:宁可多占一扇窗,也不能赌
    const l4 = await pool.acquire({
        key: 'throw',
        url: 'u4',
        allowRecycle: true,
        nextDueAt: far,
        busy: () => {
            throw new Error('探测不了');
        },
    });
    l4.release();
    await pool.reclaim();
    check(pool.inspect('throw') === 'alive', '⑫ 忙不忙判断不出来时当成忙,不收');
    await pool.closeAll();
}

console.log('\n【离线】用户关窗的两种含义');
{
    const pool = new WindowPool(HOST, offlineOpts());
    const soon = () => Date.now() + 10;
    const l1 = await pool.acquire({ key: 'k', url: 'u', allowRecycle: true, nextDueAt: soon });
    l1.release();
    const w1 = opened[opened.length - 1];
    w1._closed = true; // 用户手动关掉一扇**正显示着目标页**的窗
    check(
        pool.inspect('k') === 'closed-active',
        '⑬ 关掉正在监听的窗口 = 「我不想再监听了」,调用方据此收尾'
    );

    const l2 = await pool.acquire({ key: 'k', url: 'u', allowRecycle: true, nextDueAt: () => Date.now() + 100 });
    l2.release();
    await pool.reclaim();
    const w2 = opened[opened.length - 1];
    check(w2.page.url() === 'about:blank', '⑭ 先把它降成空转');
    w2._closed = true; // 用户随手关掉一张空白页
    check(
        pool.inspect('k') === 'closed-idle',
        '⑭ b 关掉一张被我们回收成空白页的窗 = 随手收拾桌面,与监听意图无关,任务照跑'
    );
    await pool.closeAll();
}

console.log('\n【离线】Belady 置换:淘汰「下次到点最远」的,而不是「最久没用」的');
{
    closed.length = 0;
    const pool = new WindowPool(HOST, offlineOpts({ capacity: 2 }));
    const now = Date.now();
    // A 先借(最久没用),但**马上就轮到它**;B 后借(刚用过),却要很久才轮到。
    // LRU 会淘汰 A,Belady 该淘汰 B —— 两者结论相反,这个场景才有区分力。
    (await pool.acquire({ key: 'A', url: 'urlA', allowRecycle: true, nextDueAt: () => now + 1000 })).release();
    (await pool.acquire({ key: 'B', url: 'urlB', allowRecycle: true, nextDueAt: () => now + 999000 })).release();
    (await pool.acquire({ key: 'C', url: 'urlC', allowRecycle: true, nextDueAt: () => now + 2000 })).release();
    check(
        closed.includes('urlB') && !closed.includes('urlA'),
        '⑮ 关掉的是「还有 999 秒才轮到」的 B,而不是「最久没用」的 A',
        '被关:' + (closed.join(',') || '(无)')
    );
    check(pool.stats().total === 2, '⑮ b 窗口数守住上限', JSON.stringify(pool.stats()));
    await pool.closeAll();
}

console.log('\n【离线】没有一扇窗可回收时,宁可超出上限也不丢数据');
{
    closed.length = 0;
    const pool = new WindowPool(HOST, offlineOpts({ capacity: 1 }));
    (await pool.acquire({ key: 'X', url: 'urlX', allowRecycle: false, nextDueAt: () => Date.now() + 999000 })).release();
    (await pool.acquire({ key: 'Y', url: 'urlY', allowRecycle: false, nextDueAt: () => Date.now() + 999000 })).release();
    check(
        pool.stats().total === 2 && !closed.includes('urlX'),
        '⑯ 上限 1 却有两个不可回收的任务:超出上限,而不是硬关掉一个重建不出来的窗',
        '当前 ' + pool.stats().total + ' 扇'
    );
    await pool.closeAll();
}

// ══════════════════════════════════════════════════════════════════════
// 【在线】真浏览器:策略在真页面上也得成立
// ══════════════════════════════════════════════════════════════════════
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39993;
const CDP_PORT = 39994;

if (!fs.existsSync(CHROME)) {
    console.log('\n【在线】跳过 —— 本机没找到 Chrome:' + CHROME);
} else {
    let counter = 1;
    const server = http.createServer((req, res) => {
        if (req.url.startsWith('/bump')) {
            counter++;
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
            return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        if (req.url.startsWith('/watch')) {
            // 关键:挂上 beforeunload。收窗时那一次 goto about:blank 会触发它 ——
            // 只有 accept(离开本页)才收得掉,dismiss(留在本页)会把回收永久堵死。
            res.end(
                '<!doctype html><meta charset="utf-8"><title>被监听页</title>' +
                    '<div id="val">当前值:' + counter + '</div>' +
                    '<script>window.addEventListener("beforeunload",function(e){' +
                    'e.preventDefault();e.returnValue="真的要走?";return "真的要走?"});</script>'
            );
            return;
        }
        res.end('<!doctype html><meta charset="utf-8"><title>用户页</title><div id="mark">用户自己的内容</div>');
    });
    await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
    const BASE = 'http://127.0.0.1:' + PORT;

    const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-wp-'));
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
            await sleep(500);
        }
    }
    if (!ver) {
        console.error('Chrome 没起来');
        process.exit(1);
    }
    console.log('\n【在线】' + ver.Browser + '(冒充「用户正在用的外部浏览器」)');
    await sleep(1500);

    const host = new WatchHost({
        external: {
            provider: 'manual',
            endpoint: 'http://127.0.0.1:' + CDP_PORT,
            apiBase: '',
            profileId: '',
            apiKey: '',
            closeOnFinish: false,
        },
    });
    await host.connect();
    const listTargets = async () => (await (await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list')).json());
    const userBefore = (await listTargets()).find((t) => t.type === 'page' && t.url.includes('/user'));

    // 释放地板设得很高,让这一场只走「活跃 ⇄ 空转」;释放路径离线场已经钉过
    const pool = new WindowPool(host, {
        idleFactor: 0,
        releaseFactor: 0,
        minIdleGapMs: 50,
        minReleaseGapMs: 600000,
    });
    let due = Date.now() + 5000;
    const req = { key: 'real', url: BASE + '/watch', allowRecycle: true, nextDueAt: () => due };

    const l1 = await pool.acquire(req);
    // 旁观一下弹窗到底有没有真的弹出来:没弹的话这条判据其实没被考到,得如实说,不能拿它冒充证据
    const dialogs = [];
    l1.window.page.on('dialog', (d) => dialogs.push(d.type()));
    const v1 = await l1.window.page.textContent('#val');
    // 给页面一次真实的用户手势:Chrome 只在有交互过的页面上真的弹 beforeunload,
    // 不给手势就测不到「弹了之后我们怎么应对」这条真正的判据。
    await l1.window.session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: 10,
        y: 10,
        button: 'left',
        clickCount: 1,
    });
    await l1.window.session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: 10,
        y: 10,
        button: 'left',
        clickCount: 1,
    });
    l1.release();
    check(!!v1 && v1.includes('当前值'), '⑰ 真窗口采得到数据', v1);

    const t0 = Date.now();
    await pool.reclaim();
    const cost = Date.now() - t0;
    check(
        pool.inspect('real') === 'alive' && l1.window.page.url() === 'about:blank',
        '⑱ 挂着 beforeunload 的页面照样收得掉(accept 而非 dismiss,否则回收会被自己堵死)',
        '耗时 ' + cost + ' 毫秒,当前地址 ' + l1.window.page.url() + ',期间弹窗:' + (dialogs.join(',') || '(浏览器没弹——本机这一轮没考到这条)')
    );

    await fetch(BASE + '/bump');
    const l2 = await pool.acquire(req);
    check(l2.mustNavigate === true, '⑲ 从空转唤回时,这一轮被要求先导航');
    await l2.window.page.goto(BASE + '/watch', { waitUntil: 'domcontentloaded' });
    const v2 = await l2.window.page.textContent('#val');
    l2.release();
    check(
        !!v2 && v2 !== v1,
        '⑲ b 导航回去之后采到的是**新数据**,没因为回收丢掉这一轮',
        v1 + ' → ' + v2
    );

    // 用户随手关掉一张空白页:槽位失效,但任务该继续
    await pool.reclaim();
    const blankTargetId = l2.window.targetId;
    const bs = await host.newBrowserSession();
    await bs.send('Target.closeTarget', { targetId: blankTargetId });
    await bs.detach().catch(() => undefined);
    await sleep(800);
    check(
        pool.inspect('real') === 'closed-idle',
        '⑳ 用户关掉空转中的窗口 → 报「closed-idle」,门面据此重开一扇继续监听(而不是停掉任务)'
    );
    const l3 = await pool.acquire(req);
    check(
        l3.window.targetId !== blankTargetId,
        '⑳ b 下一轮重开了一扇新的窗口',
        blankTargetId.slice(0, 8) + ' → ' + l3.window.targetId.slice(0, 8)
    );
    l3.release();

    await pool.closeAll();
    await host.close();
    await sleep(1000);
    const after = await listTargets();
    check(
        !after.some((t) => t.type === 'page' && t.url.includes('/watch')),
        '㉑ 收尾后我们的窗口一扇不剩'
    );
    check(
        after.some((t) => t.targetId === userBefore.targetId && t.url === userBefore.url),
        '㉑ b 用户的页面全程原封不动',
        userBefore.url
    );

    proc.kill();
    server.close();
}

console.log('\n结果:' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
