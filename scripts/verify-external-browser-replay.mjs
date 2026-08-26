// 回放端「接管外部浏览器」端到端自检。**零商业软件依赖**:自起一个带 --remote-debugging-port 的
// chromium 冒充外部浏览器,用 manual 提供方接管,跑真 MacroRunner 全链路。
//
// 断言的是**主干**(必须通):
//   ① 宏步骤正常执行(goto / waitForSelector)
//   ② 数据提取正常(list 模式逐项采字段)
//   ③ 拦截器改写生效(context.route 在 connectOverCDP 下可用)
//   ④ 自建反检测注入**确实被跳过**(页面里 navigator.plugins 不是我们那套假值)
//   ⑤ 拆机不误关外部浏览器(manual 语义:不是我们启的就不该我们关),且 provider.stop() 被调用
//
// 只观测不断言的是**四项定制能力**(JS Hook / saveBodies / 下载捕获 / record 时间线)——
// 按既定边界它们在此模式下「能用就用、不能用就算」,故跑完只打印一张能力矩阵供参考,不影响成败。
//
// 用法:npm run build && MACRO_HEADLESS=1 node scripts/verify-external-browser-replay.mjs
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { MacroRunner } = require('../dist/core/macro-runner.js');
const { registerBrowserProvider } = require('../dist/core/browser-providers/index.js');
const { chromium } = require('playwright');

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
let failed = false;
function check(cond, label) {
    console.log((cond ? '✅ ' : '❌ ') + label);
    if (!cond) failed = true;
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'macro-extreplay-'));
const errorsDir = path.join(tmp, 'errors');
const downloadsDir = path.join(tmp, 'downloads');
const timelinesDir = path.join(tmp, 'timelines');
const dumpsDir = path.join(tmp, 'dumps');

// ---------- 本地站点:列表 + 一个会发 POST 的按钮 + 一个下载链接 ----------
let receivedBody = null;
const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/echo') {
        let raw = '';
        req.on('data', (c) => {
            raw += c;
        });
        req.on('end', () => {
            receivedBody = raw;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
        });
        return;
    }
    if (req.url === '/file.txt') {
        res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            // 文件名只用 ASCII:HTTP 头不允许非 ASCII 原文(Node 会直接 ERR_INVALID_CHAR)
            'Content-Disposition': 'attachment; filename="external-download.txt"',
        });
        res.end('下载内容');
        return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
        '<!doctype html><meta charset="utf-8"><title>外部浏览器接管自检</title>' +
            '<ul id="list">' +
            '<li class="row"><span class="n">甲</span><span class="p">11</span></li>' +
            '<li class="row"><span class="n">乙</span><span class="p">22</span></li>' +
            '<li class="row"><span class="n">丙</span><span class="p">33</span></li>' +
            '</ul>' +
            '<a id="dl" href="/file.txt" download>下载</a>' +
            '<script>setTimeout(function(){var e=document.createElement("div");e.id="late";e.textContent="稍后";document.body.appendChild(e);},2500);</script>' +
            '<script>' +
            'window.__plugins = navigator.plugins ? navigator.plugins.length : -1;' +
            'fetch("/echo",{method:"POST",headers:{"Content-Type":"application/json"},' +
            'body:JSON.stringify({page:1,size:20,debug:true})}).then(function(){' +
            'var d=document.createElement("div");d.id="posted";d.textContent="已发送";' +
            'document.body.appendChild(d);});' +
            '</script>'
    );
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port + '/';

// ---------- 「外部浏览器」:自起一个开着 CDP 端口的持久 context ----------
const CDP_PORT = 9411;
const extUserDir = path.join(tmp, 'ext-profile');
const externalBrowser = await chromium.launchPersistentContext(extUserDir, {
    headless: process.env.MACRO_HEADLESS === '1',
    args: ['--remote-debugging-port=' + CDP_PORT],
});

// ---------- 假提供方:包住 manual,顺带记账验证 stop() 真被调用 ----------
let stopCalls = 0;
const manualProvider = require('../dist/core/browser-providers/index.js').getBrowserProvider('manual');
registerBrowserProvider({
    name: '_selfcheck',
    label: '自检(包住 manual)',
    start: async (cfg) => {
        const inner = await manualProvider.start(cfg);
        return {
            wsEndpoint: inner.wsEndpoint,
            stop: async () => {
                stopCalls += 1;
                await inner.stop();
            },
        };
    },
});

const macro = {
    name: '外部浏览器接管自检',
    steps: [
        { type: 'goto', url: base },
        { type: 'waitForSelector', selector: '#posted' },
        { type: 'click', selector: '#dl' },
        { type: 'waitForSelector', selector: '#late' },
    ],
    extract: {
        mode: 'list',
        listSelector: '.row',
        fields: [
            { name: '名称', selector: '.n', type: 'text' },
            { name: '数值', selector: '.p', type: 'text' },
        ],
    },
};

// 拦截器:把 POST body 的 size 改成 100、删掉 debug —— 验证 route 在 connectOverCDP 下可用
const requestRules = {
    enabled: true,
    rules: [{ urlPattern: '**/echo', set: { size: 100, injected: 'yes' }, remove: ['debug'] }],
    record: { enabled: true, saveBodies: { enabled: true, urlPatterns: ['**/echo'] } },
    jsHooks: { enabled: true, rules: [{ urlPattern: '**', apis: ['fetch', 'json'] }] },
};

const runner = new MacroRunner(
    errorsDir,
    20000,
    undefined,
    {
        externalBrowser: {
            provider: '_selfcheck',
            endpoint: 'http://127.0.0.1:' + CDP_PORT,
            apiBase: '',
            profileId: '',
            closeOnFinish: true,
        },
        requestRules,
    },
    downloadsDir,
    timelinesDir,
    dumpsDir
);

const result = await runner.run(macro);

console.log('');
console.log('========== 主干断言(必须通) ==========');
check(result.ok === true, '① 宏回放成功(error=' + (result.error ? result.error.message : '无') + ')');
check(result.rows && result.rows.length === 3, '① 步骤执行到位,采到 3 行(实际 ' + (result.rows ? result.rows.length : 0) + ')');
check(
    result.rows && result.rows[0]['名称'] === '甲' && result.rows[2]['数值'] === '33',
    '② 数据提取字段值正确(' + JSON.stringify(result.rows && result.rows[0]) + ')'
);

let parsed = null;
try {
    parsed = JSON.parse(receivedBody);
} catch {
    /* 保持 null */
}
check(
    parsed && parsed.size === 100 && parsed.injected === 'yes' && parsed.debug === undefined && parsed.page === 1,
    '③ 拦截器改写在接管模式下生效(服务端实收 ' + receivedBody + ')'
);

// ④ 反检测跳过:自建脚本会把 navigator.plugins 顶成 5 个假值;跳过了就应保持浏览器自身的值。
// 用同一个外部浏览器另开一页去问(回放页已随拆机关闭),它与回放页共享同一个浏览器实例。
const probePage = await externalBrowser.newPage();
await probePage.goto(base);
const pluginCount = await probePage.evaluate('navigator.plugins.length');
await probePage.close();
check(
    pluginCount !== 5,
    '④ 自建反检测未注入到外部浏览器(navigator.plugins.length=' + pluginCount + ',非我们那套假值 5)'
);

// ⑤ 拆机语义
let aliveOk = false;
try {
    const p = await externalBrowser.newPage();
    await p.close();
    aliveOk = true;
} catch {
    aliveOk = false;
}
check(aliveOk, '⑤ 外部浏览器在回放拆机后仍存活(manual 不替用户关浏览器)');
check(stopCalls === 1, '⑤ provider.stop() 恰好被调用 1 次(实际 ' + stopCalls + ' 次,漏调会让环境一直挂着)');

// ---------- 能力矩阵:只观测、不断言 ----------
const countFiles = (dir, pred) => {
    if (!existsSync(dir)) {
        return 0;
    }
    return readdirSync(dir).filter(pred).length;
};
const timelineFiles = countFiles(timelinesDir, (f) => f.endsWith('.jsonl'));
const recIndexFiles = countFiles(dumpsDir, (f) => f.startsWith('rec-index-'));
const jsHookFiles = countFiles(dumpsDir, (f) => f.startsWith('jshook-index-'));
const downloadFiles = countFiles(downloadsDir, () => true);

console.log('');
console.log('========== 能力矩阵(尽力而为,不影响成败) ==========');
console.log('  按既定边界,以下四项在接管外部浏览器时「能用就用、不能用就算」,此处只记录现状:');
const mat = (name, ok, note) => console.log('  ' + (ok ? '可用  ' : '不可用') + ' | ' + name + '  ' + note);
mat('record 时间线', timelineFiles > 0, '(timelines/*.jsonl = ' + timelineFiles + ')');
mat('record.saveBodies', recIndexFiles > 0, '(dumps/rec-index-* = ' + recIndexFiles + ')');
mat('JS Hook 探针', jsHookFiles > 0, '(dumps/jshook-index-* = ' + jsHookFiles + ')');
mat('下载捕获', downloadFiles > 0, '(downloads/ 文件数 = ' + downloadFiles + ';已真实点击下载链接)');

await externalBrowser.close().catch(() => undefined);
server.close();
rmSync(tmp, { recursive: true, force: true });

console.log('');
console.log(failed ? '❌ 接管外部浏览器 E2E 未通过' : '✅ 接管外部浏览器 E2E 主干全部通过');
process.exit(failed ? 1 : 0);
