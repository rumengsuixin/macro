// 真机接管自检:在**用户已经打开的 AdsPower 环境**里跑旁路监听,盯本地陪练页 8891。
//
// 与其它监听自检的分工:那些用自起的 chromium 冒充「用户的浏览器」,证的是逻辑对;
// 这一条用**真的指纹浏览器、真的用户环境**,证的是「搭便车」这套所有权语义在真环境下站得住 ——
// 接管不启动、收尾不关他的浏览器、他自己的页面一个不少、地址一字未变。
//
// 前置(两样都要,缺一即无从谈起,故本脚本不替你准备):
//   · AdsPower 里手动打开一个环境
//   · 另开一个终端跑 `node scripts/watch-demo-server.mjs`(陪练页,数据会变)
// 覆盖:空采集告警 / 疑似批量丢失 / 下载捕获 / 三态窗口池空转唤回 / 用户手动关窗 / 零残留。
// 全程只访问本机 8891,不碰任何站点、不消耗账号凭证。
import fs from 'node:fs';
import path from 'node:path';
import { PassiveWatcher } from '../dist/core/passive-watcher.js';

const BASE = 'http://127.0.0.1:8891';
const OUT_DIR = path.resolve('watch/.livetest');
fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const EXTERNAL = { provider: 'adspower-attach', apiBase: '', profileId: '', apiKey: '', closeOnFinish: false };
const EXTRACT = {
    mode: 'list',
    listSelector: '#orders tbody tr',
    fields: [
        { name: '订单号', selector: '.c-no', type: 'text' },
        { name: '商品', selector: '.c-name', type: 'text' },
        { name: '金额', selector: '.c-amount', type: 'text' },
        { name: '状态', selector: '.c-status', type: 'text' },
    ],
};

let pass = 0;
let fail = 0;
const check = (ok, label, extra) => {
    console.log('  ' + (ok ? '✔' : '✘') + ' ' + label + (extra ? ' —— ' + extra : ''));
    if (ok) pass++;
    else fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mutate = async (op) => {
    const r = await fetch(BASE + '/mutate?op=' + op, { method: 'POST' });
    const j = await r.json();
    console.log('  [陪练页] ' + j.message);
    return j;
};
/** 等到条件成立;超时返回 false 而不是抛 —— 断言由调用方写,超时本身也是一种结论 */
const waitFor = async (label, cond, timeoutMs) => {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
        if (await cond()) return true;
        await sleep(1000);
    }
    console.log('  (等待超时:' + label + ')');
    return false;
};

// ── 拿到浏览器的 DevTools HTTP 端口,用来观察「我们那扇窗现在什么状态」 ──
// 观察走独立的 HTTP 接口而不是再连一条 CDP:少一条连接,就少一份污染被观测对象的可能。
import { startExternalBrowser } from '../dist/core/browser-providers/index.js';
const launched = await startExternalBrowser(EXTERNAL);
const wsUrl = launched.cdpEndpoint || launched.wsEndpoint || '';
const devtoolsBase = 'http://' + new URL(wsUrl.replace(/^ws/, 'http')).host;
console.log('[环境] DevTools 端口:' + devtoolsBase);
const listTargets = async () => {
    const r = await fetch(devtoolsBase + '/json/list');
    return (await r.json()).filter((t) => t.type === 'page');
};
const before = await listTargets();
console.log('[前置] 环境里已有 ' + before.length + ' 个页面(这些都是用户自己的,全程不该被动)');
const beforeIds = new Set(before.map((t) => t.id));
const beforeUrls = before.map((t) => t.url);

// ══ ② 空采集告警:有行但字段全空 ══════════════════════════════════
console.log('\n【②】所有字段清空 → 连续 3 轮后告警一次,且措辞点明是字段全空');
await mutate('reset');
const snaps2 = [];
const errs2 = [];
const w2 = new PassiveWatcher({
    external: EXTERNAL,
    url: BASE + '/',
    extract: EXTRACT,
    rowKey: '订单号',
    intervalMs: 3000,
    refresh: 'reload',
    emptyAlertRounds: 3,
    outFile: path.join(OUT_DIR, 'phase2.jsonl'),
    onSnapshot: (i) => snaps2.push(i),
    onError: (m) => errs2.push(m),
});
await w2.start();
await waitFor('首轮基线', async () => snaps2.length >= 1, 40000);
check(snaps2.length >= 1 && snaps2[0].rows.length === 5, '② 基线采到 5 行', (snaps2[0]?.rows.length ?? 0) + ' 行');
await mutate('blank');
await waitFor('空采集告警', async () => errs2.some((m) => m.includes('什么也没采到')), 40000);
const empty2 = errs2.filter((m) => m.includes('什么也没采到'));
check(empty2.length === 1, '② 到阈值报了且只报一次', empty2.length + ' 次');
check((empty2[0] || '').includes('字段全是空的'), '② 措辞点明是字段全空', (empty2[0] || '').slice(0, 46));
check(w2.getStatus().consecutiveEmpty >= 3, '② consecutiveEmpty 逐轮累加', String(w2.getStatus().consecutiveEmpty));
const before3 = errs2.length;
await sleep(7000);
check(errs2.length === before3, '② 继续空下去不再刷屏', '新增 ' + (errs2.length - before3) + ' 条');
await mutate('reset');
await waitFor('恢复', async () => w2.getStatus().consecutiveEmpty === 0, 40000);
check(w2.getStatus().consecutiveEmpty === 0, '② 采到数据后计数复位');
await w2.stop();

// ══ ③ 疑似批量丢失 ═══════════════════════════════════════════════
console.log('\n【③】清空整张表 → massRemoval');
const changes3 = [];
const w3 = new PassiveWatcher({
    external: EXTERNAL,
    url: BASE + '/',
    extract: EXTRACT,
    rowKey: '订单号',
    intervalMs: 3000,
    refresh: 'reload',
    outFile: path.join(OUT_DIR, 'phase3.jsonl'),
    onChange: (i) => changes3.push(i),
});
await w3.start();
await waitFor('首轮基线', async () => changes3.length >= 1, 40000);
await mutate('clear');
// 0 行时 extractor 会空等 30 秒(已知限制,第 6 步再调),故给足 90 秒
await waitFor('批量丢失记录', async () => changes3.some((c) => c.diff?.massRemoval), 90000);
const mass = changes3.find((c) => c.diff?.massRemoval);
check(!!mass, '③ 判出了疑似批量丢失');
check(mass?.diff?.removed?.length === 5 && mass?.diff?.added?.length === 0, '③ 5 行全移除且无新增',
    (mass?.diff?.removed?.length ?? '-') + ' 移除 / ' + (mass?.diff?.added?.length ?? '-') + ' 新增');
check(mass?.diff?.keyField === '订单号', '③ 用的是配置的行键', String(mass?.diff?.keyField));
await w3.stop();

// ══ ④ 下载捕获 ═══════════════════════════════════════════════════
console.log('\n【④】?dl=1 自动下载 → 字节落我们自己的目录');
await mutate('reset');
const dlDir = path.join(OUT_DIR, 'downloads');
const dls = [];
const w4 = new PassiveWatcher({
    external: EXTERNAL,
    url: BASE + '/?dl=1',
    extract: EXTRACT,
    intervalMs: 5000,
    refresh: 'reload',
    outFile: path.join(OUT_DIR, 'phase4.jsonl'),
    download: { urlPattern: '*export*', dir: dlDir },
    onDownload: (i) => dls.push(i),
});
await w4.start();
await waitFor('下载落盘', async () => fs.existsSync(dlDir) && fs.readdirSync(dlDir).length > 0, 60000);
const files = fs.existsSync(dlDir) ? fs.readdirSync(dlDir) : [];
check(files.length > 0, '④ 捕获到下载文件', files.join('、') || '(无)');
const expect = Buffer.from(await (await fetch(BASE + '/export.csv')).arrayBuffer());
const got = files.length ? fs.readFileSync(path.join(dlDir, files[0])) : Buffer.alloc(0);
check(got.length === expect.length, '④ 字节完整(与直接下载一致)', got.length + ' / ' + expect.length + ' 字节');
check(got.toString('utf8').includes('订单号,商品,金额,状态'), '④ 内容是真的 CSV');
await w4.stop();

// ══ ⑤ 窗口回收:空转后唤回,必须先导航再采 ═════════════════════════
console.log('\n【⑤】不刷新 + 允许回收,间隔 30 秒 → 窗口降空转,唤回后仍采到新值');
await mutate('reset');
const snaps5 = [];
const w5 = new PassiveWatcher({
    external: EXTERNAL,
    url: BASE + '/',
    extract: EXTRACT,
    rowKey: '订单号',
    intervalMs: 30000,
    refresh: 'none',
    allowRecycle: true,
    outFile: path.join(OUT_DIR, 'phase5.jsonl'),
    onSnapshot: (i) => snaps5.push(i),
});
await w5.start();
await waitFor('首轮', async () => snaps5.length >= 1, 60000);
const ours = async () => (await listTargets()).filter((t) => !beforeIds.has(t.id));
const mine = await ours();
check(mine.length === 1, '⑤ 只多开了一扇我们自己的窗', mine.length + ' 扇');
const blanked = await waitFor('降为空转', async () => (await ours()).some((t) => t.url === 'about:blank'), 25000);
check(blanked, '⑤ 闲着时窗口被降成空白页(内存归还)');
await mutate('change'); // 趁它空转时改数据:唤回那轮必须先导航,否则就会对着空白页采 0 行
const got5 = await waitFor('唤回后采到新数据', async () => snaps5.length >= 2 && snaps5[snaps5.length - 1].rows.length === 5, 60000);
check(got5, '⑤ 唤回那轮先导航再采,拿到 5 行而不是空白页');
const last5 = snaps5[snaps5.length - 1];
check(
    last5 && JSON.stringify(last5.rows) !== JSON.stringify(snaps5[0].rows),
    '⑤ 采到的是空转期间改过的新值'
);
await w5.stop();

// ══ ⑥ 用户手动关掉监听窗口 ═══════════════════════════════════════
console.log('\n【⑥】手动关掉监听窗口(模拟用户随手关窗)→ 安静停止');
const snaps6 = [];
const w6 = new PassiveWatcher({
    external: EXTERNAL,
    url: BASE + '/',
    extract: EXTRACT,
    intervalMs: 3000,
    refresh: 'reload',
    outFile: path.join(OUT_DIR, 'phase6.jsonl'),
    onSnapshot: (i) => snaps6.push(i),
});
await w6.start();
await waitFor('首轮', async () => snaps6.length >= 1, 40000);
const mine6 = await ours();
check(mine6.length === 1, '⑥ 找到我们那扇窗', mine6.map((t) => t.url).join(''));
if (mine6[0]) {
    await fetch(devtoolsBase + '/json/close/' + mine6[0].id);
}
const stopped = await waitFor('监听停止', async () => !w6.getStatus().running, 30000);
check(stopped, '⑥ 关掉正显示目标页的窗 = 停止监听(不自作主张重开)');
await w6.stop().catch(() => {});

// ══ 收尾:用户自己的页面全程未被动 ═══════════════════════════════
console.log('\n【收尾】用户自己的页面');
const after = await listTargets();
const leftovers = after.filter((t) => !beforeIds.has(t.id));
check(leftovers.length === 0, '⑦ 没有留下任何我们开的窗口', leftovers.map((t) => t.url).join('、') || '零残留');
const afterUrls = after.filter((t) => beforeIds.has(t.id)).map((t) => t.url);
check(
    afterUrls.length === beforeUrls.length && afterUrls.every((u, i) => u === beforeUrls[i]),
    '⑦ 用户原有页面一个不少、地址一字未变',
    afterUrls.length + '/' + beforeUrls.length + ' 个'
);

console.log('\n────────── 结论 ──────────');
console.log('  通过 ' + pass + ' 项,失败 ' + fail + ' 项');
console.log('  记录目录:' + OUT_DIR);
process.exit(fail === 0 ? 0 : 1);
