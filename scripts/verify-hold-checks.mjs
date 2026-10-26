// 挂起请求列表「勾选不被清掉」自检(界面层,离线)。
// 背景:挂起请求列表每次重画(新请求到达 / 单条处置 / 顺序放行每放一条)都会把用户已勾的行清空。
// 现按 holdId 记住勾选、重画后勾回,全选框跟随实际勾选。
//
// 做法:无头浏览器直接加载编译好的界面 dist/renderer/index.html,把主进程一侧换成假的 electronAPI
// (记录 continue/abort 调用、手动推送「请求被挂起」事件),真点界面上的勾选框与按钮。
//
// 用法:npm run build 后 node scripts/verify-hold-checks.mjs
//   本机缺 headless_shell 时前置 PLAYWRIGHT_BROWSERS_PATH=<repo>/build/ms-playwright
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const rendererDir = path.join(root, 'dist', 'renderer');

// 界面是 type=module 脚本,file:// 下会被 Chromium 的同源策略拦掉,故用本机服务提供 dist/renderer
const server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.join(rendererDir, name);
    if (!file.startsWith(rendererDir) || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end();
        return;
    }
    const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8';
    res.writeHead(200, { 'Content-Type': type });
    res.end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const indexUrl = `http://127.0.0.1:${server.address().port}/index.html`;

let failed = 0;
function assert(cond, msg) {
    console.log(`  ${cond ? '✅' : '❌'} ${msg}`);
    if (!cond) {
        failed += 1;
    }
}

// 假的主进程:on* 记下回调;continue/abort 记下调用;其余接口给个空结果,让界面能正常初始化
const STUB = () => {
    const callbacks = {};
    const calls = [];
    const defaults = {
        listMacros: [],
        listPlugins: [],
        listBrowserProviders: [],
        listConfigFiles: [],
        listWatchTasks: { tasks: [], statuses: [] },
        aiListProfiles: { profiles: [], defaultProfileId: '' },
        getReplayProfiles: { activeProfile: 'default', names: ['default'] },
        getHooksConfig: { enabled: false },
        getBrowserConfig: {
            launchMode: 'builtin',
            external: { provider: 'adspower', endpoint: '', apiBase: '', profileId: '', apiKey: '', closeOnFinish: true },
            persistProfile: false,
            userDataDir: '',
            injectRecordingSession: false,
            injectRecordingLocalStorage: false,
            useSystemChrome: true,
        },
    };
    window.__holdTest = { callbacks, calls };
    window.electronAPI = new Proxy(
        {},
        {
            get(_t, name) {
                if (typeof name !== 'string') {
                    return undefined;
                }
                if (name.startsWith('on')) {
                    return (cb) => {
                        callbacks[name] = cb;
                    };
                }
                if (name === 'continueRequest' || name === 'abortRequest') {
                    return (runId, holdId) => {
                        calls.push({ op: name === 'continueRequest' ? 'continue' : 'abort', runId, holdId });
                    };
                }
                return async () => (name in defaults ? JSON.parse(JSON.stringify(defaults[name])) : null);
            },
        }
    );
};

const browser = await chromium.launch();
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
await page.addInitScript(STUB);
await page.goto(indexUrl);
await page.waitForFunction(() => !!window.__holdTest.callbacks.onRequestHeld, null, { timeout: 15000 });

const push = (holdId, isResend = false) =>
    page.evaluate(
        ([id, rs]) =>
            window.__holdTest.callbacks.onRequestHeld({
                runId: 7,
                holdId: id,
                url: `https://studio.youtube.com/youtubei/v1/upload/createvideo?n=${id}`,
                method: 'POST',
                isResend: rs,
            }),
        [holdId, isResend]
    );
const box = (id) => page.locator(`#hold-list input[data-hold-id="${id}"]`);
const rowIds = () =>
    page.$$eval('#hold-list input[data-hold-id]', (els) => els.map((e) => Number(e.dataset.holdId)));
const checkedIds = () =>
    page.$$eval('#hold-list input[data-hold-id]:checked', (els) => els.map((e) => Number(e.dataset.holdId)));
const selectAll = () => page.isChecked('#hold-select-all');
const calls = () => page.evaluate(() => window.__holdTest.calls.slice());
const clearCalls = () => page.evaluate(() => (window.__holdTest.calls.length = 0));
const rowBtn = (id, cls) => page.locator(`#hold-list .hold-row:has(input[data-hold-id="${id}"]) button.${cls}`);
const same = (a, b) => JSON.stringify([...a].sort((x, y) => x - y)) === JSON.stringify([...b].sort((x, y) => x - y));

console.log('\n① 勾好两条后,又来了一条新的挂起请求');
await push(1);
await push(2);
await push(3, true);
await page.waitForSelector('#pause-overlay.show');
await box(1).check();
await box(3).check();
await push(4);
assert(same(await rowIds(), [1, 2, 3, 4]), '列表里 4 条都在');
assert(same(await checkedIds(), [1, 3]), `原先勾的 1、3 还勾着,新来的 4 没勾(实际勾着:${await checkedIds()})`);
assert((await selectAll()) === false, '没全勾,全选框不勾');

console.log('\n② 单独点另一条的「阻断」');
await clearCalls();
await rowBtn(2, 'hold-abort').click();
assert(JSON.stringify(await calls()) === JSON.stringify([{ op: 'abort', runId: 7, holdId: 2 }]), '只阻断了第 2 条');
assert(same(await rowIds(), [1, 3, 4]) && same(await checkedIds(), [1, 3]), `1、3 仍勾着(实际:${await checkedIds()})`);

console.log('\n③ 点「阻断选中」');
await clearCalls();
await page.click('#hold-abort-selected');
assert(same((await calls()).map((c) => c.holdId), [1, 3]) && (await calls()).every((c) => c.op === 'abort'), '阻断的正好是勾着的 1、3');
assert(same(await rowIds(), [4]) && same(await checkedIds(), []), '只剩没勾的 4');

console.log('\n④ 全选框跟随实际勾选');
await push(5);
await page.check('#hold-select-all');
assert(same(await checkedIds(), [4, 5]), '点全选 → 4、5 都勾上');
await push(6);
assert(same(await checkedIds(), [4, 5]), `新来 6:4、5 仍勾着,6 没勾(实际:${await checkedIds()})`);
assert((await selectAll()) === false, '有一条没勾 → 全选框自动取消');
await box(6).check();
assert((await selectAll()) === true, '把 6 也勾上 → 全选框自动勾上');
await box(5).uncheck();
assert((await selectAll()) === false, '取消勾 5 → 全选框自动取消');
await box(5).check();

console.log('\n⑤ 顺序放行途中,剩下排队的仍勾着');
await push(7); // 不勾,不应被放行
await page.fill('#hold-seq-interval', '400');
await clearCalls();
await page.click('#hold-continue-sequential');
await page.waitForTimeout(150); // 第 1 条立即放,第 2 条要等 400 毫秒
assert(same((await calls()).map((c) => c.holdId), [4]), '第 1 条(4)立即放行');
assert(same(await checkedIds(), [5, 6]), `还在排队的 5、6 仍勾着,看得出谁还没放(实际:${await checkedIds()})`);
await page.waitForFunction(() => window.__holdTest.calls.length >= 3, null, { timeout: 5000 });
await page.waitForTimeout(500);
const seq = await calls();
assert(JSON.stringify(seq.map((c) => c.holdId)) === '[4,5,6]' && seq.every((c) => c.op === 'continue'), `按顺序放行 4→5→6,没勾的 7 没动(实际:${seq.map((c) => c.holdId)})`);
assert(same(await rowIds(), [7]), '列表只剩 7');

console.log('\n⑥ 顺序放行中途停止,剩下的照样勾着,可以接着放');
await push(8);
await push(9);
await push(10);
for (const id of [8, 9, 10]) {
    await box(id).check();
}
await page.fill('#hold-seq-interval', '1000');
await clearCalls();
await page.click('#hold-continue-sequential');
await page.waitForTimeout(150);
await page.click('#hold-seq-stop');
assert(same((await calls()).map((c) => c.holdId), [8]), '停止前只放了 8');
assert(same(await checkedIds(), [9, 10]), `停止后 9、10 仍勾着(实际:${await checkedIds()})`);
await clearCalls();
await page.click('#hold-continue-selected');
assert(same((await calls()).map((c) => c.holdId), [9, 10]), '直接点「并发放行选中」就能接着放 9、10,不用重勾');

console.log('\n⑦ 回放结束清空');
await page.evaluate(() => window.__holdTest.callbacks.onRequestHoldsCleared());
assert(same(await rowIds(), []) && (await selectAll()) === false, '列表清空、全选框不勾');
assert(!(await page.isVisible('#pause-overlay.show')), '弹框收起');

assert(pageErrors.length === 0, `界面没有报错${pageErrors.length ? ':' + pageErrors[0] : ''}`);
await browser.close();
server.close();
if (failed > 0) {
    console.log(`\n❌ 未通过 ${failed} 项`);
    process.exit(1);
}
console.log('\n✅ 全部通过');
process.exit(0);
