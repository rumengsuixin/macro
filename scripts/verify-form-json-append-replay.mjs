// 回放端「嵌套 JSON 数组追加」端到端自检 + **落盘时序**确证。
//
// 复刻 Google Ads RPC 的真实形态:form body 里 __ar 字段的值是一整段 URL 编码的 JSON,
// 用 formJsonAppend 往其内部 9.1 这个数组追加一个元素,断言**服务端实收**的 body 里
// 9.1 有 2 个元素、__ar 其余内容与 body 其它字段一字未动。
//
// 同时开着 record.saveBodies 落盘同一条请求,断言落盘文件里 9.1 仍是 **1 个元素**——
// 即 saveBodies(CDP Fetch)抓的是**改写前**的原始 body,不能拿它验证 rules 改写是否生效。
// 这条时序事实很反直觉、又直接决定「真实链路怎么验证」,故固定测住防回归。
//
// 用法:MACRO_HEADLESS=1 node scripts/verify-form-json-append-replay.mjs
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { MacroRunner } = require('../dist/core/macro-runner.js');
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

let failed = 0;
function assert(cond, msg) {
    if (cond) {
        console.log(`  ✅ ${msg}`);
    } else {
        console.error(`  ❌ ${msg}`);
        failed += 1;
    }
}

// 原始 __ar:9.1 里先有一个元素;另有 "3" 作为「同字段内不该被动的内容」哨兵
const AR = JSON.stringify({ 1: '8481619903', 5: 7, 9: { 1: [{ 1: '412564262009' }] }, 3: 'keep' });
let receivedBody = null;

const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) {
        // 页面用 x-www-form-urlencoded 发一条含 __ar 的 POST,完成后插 #done
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><title>form-json-append</title>
<div id="host">初始化…</div>
<script>
  var p = new URLSearchParams();
  p.set('hl', 'zh_CN');
  p.set('__ar', ${JSON.stringify(AR)});
  p.set('activityType', 'SAVE');
  fetch('/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: p.toString()
  }).then(function () {
    var d = document.createElement('div'); d.id = 'done'; d.textContent = 'POST 已完成'; document.body.appendChild(d);
  }).catch(function (e) {
    var d = document.createElement('div'); d.id = 'failed'; d.textContent = String(e);
    document.body.appendChild(d);
  });
</script>`);
        return;
    }
    if (req.method === 'POST' && req.url.startsWith('/rpc')) {
        let data = '';
        req.on('data', (c) => {
            data += c;
        });
        req.on('end', () => {
            receivedBody = data;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
        });
        return;
    }
    res.writeHead(404);
    res.end('not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const pageUrl = `http://127.0.0.1:${port}/`;
console.log(`本地 RPC 服务已启动:${pageUrl}`);

const dumpsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-fja-dumps-'));
const timelinesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-fja-tl-'));

const sessionOptions = {
    requestRules: {
        enabled: true,
        rules: [
            {
                urlPattern: '*/rpc*',
                bodyType: 'form',
                formJsonAppend: { __ar: { path: '9.1', value: { 1: '412419683672' } } },
            },
        ],
        // 同一条请求也落盘,用来确证「落盘抓的是改写前的体」
        record: {
            enabled: true,
            urlPattern: '*',
            includeBody: true,
            saveBodies: [{ urlPattern: '*/rpc*', request: true, response: false }],
        },
    },
};

const macro = {
    name: 'form-json-append-replay-test',
    version: 1,
    steps: [
        { type: 'goto', url: pageUrl },
        { type: 'waitForSelector', selector: '#done', timeout: 15000 },
    ],
};

fs.mkdirSync(path.join(root, 'errors'), { recursive: true });
const runner = new MacroRunner(
    path.join(root, 'errors'),
    undefined,
    undefined,
    sessionOptions,
    undefined,
    timelinesDir,
    dumpsDir
);

let result;
try {
    result = await Promise.race([
        runner.run(macro),
        new Promise((_, reject) => setTimeout(() => reject(new Error('自检硬超时(40s)')), 40000)),
    ]);
} catch (err) {
    console.error('❌ 回放异常:', err.message);
    server.close();
    process.exit(1);
}
server.close();

console.log('\n========== ① 服务端实收 body(改写后) ==========');
console.log(receivedBody);
assert(result && result.ok === true, '回放成功(result.ok=true)');
{
    const p = receivedBody ? new URLSearchParams(receivedBody) : new URLSearchParams();
    let got = null;
    try {
        got = JSON.parse(p.get('__ar'));
    } catch {
        /* 保持 null,由下方断言报错 */
    }
    assert(!!got, '服务端收到的 __ar 是合法 JSON');
    assert(got && got['9']['1'].length === 2, '服务端实收 9.1 有 2 个元素(追加真的发出去了)');
    assert(
        got && JSON.stringify(got['9']['1'][1]) === '{"1":"412419683672"}',
        '追加的元素内容正确'
    );
    assert(got && got['9']['1'][0]['1'] === '412564262009', '原有元素原样保留');
    assert(got && got['3'] === 'keep' && got['1'] === '8481619903', '同字段内其余内容不变');
    assert(p.get('hl') === 'zh_CN' && p.get('activityType') === 'SAVE', 'body 其它字段不变');
}

console.log('\n========== ② 落盘文件(saveBodies)==========');
{
    const files = fs.readdirSync(dumpsDir).filter((f) => f.endsWith('-req.bin'));
    assert(files.length >= 1, `saveBodies 落下了请求体文件(${files.length} 个)`);
    if (files.length >= 1) {
        const dumped = fs.readFileSync(path.join(dumpsDir, files[0]), 'utf8');
        const ar = new URLSearchParams(dumped).get('__ar');
        const n = ar ? JSON.parse(ar)['9']['1'].length : -1;
        console.log(`落盘 __ar = ${ar}`);
        assert(
            n === 1,
            '落盘体里 9.1 仍是 1 个元素 —— saveBodies 抓的是**改写前**的原始 body,不能用它验证 rules 是否生效'
        );
    }
}

fs.rmSync(dumpsDir, { recursive: true, force: true });
fs.rmSync(timelinesDir, { recursive: true, force: true });

if (failed > 0) {
    console.error(`\n自检失败:${failed} 项未通过。`);
    process.exit(1);
}
console.log('\n全部通过 ✅  formJsonAppend 回放端真跑通;落盘=改写前、服务端=改写后。');
