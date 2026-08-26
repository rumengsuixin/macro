// AdsPower 本地接口连通性诊断。不改任何配置、不启浏览器,只发几个只读请求并把**原始响应**打出来。
// 用途:当「测试连接」报了看不懂的错(尤其 401),用它分清到底是谁在拒绝——
// AdsPower 本身?系统代理?安全软件?还是那个端口上根本是别的程序?
//
// 用法:
//   node scripts/diagnose-adspower.mjs                      # 用配置文件里的地址
//   node scripts/diagnose-adspower.mjs http://127.0.0.1:20725 [环境编号] [密钥]
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

// ---------- 取参数:命令行优先,否则读配置文件 ----------
let apiBase = process.argv[2];
let profileId = process.argv[3];
let apiKey = process.argv[4];
if (!apiBase) {
    const cfgPath = path.join(root, 'config', 'browser-config.json');
    try {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
        apiBase = cfg?.external?.apiBase;
        profileId = profileId ?? cfg?.external?.profileId;
        apiKey = apiKey ?? cfg?.external?.apiKey;
        console.log('已从配置文件读取:' + cfgPath);
    } catch {
        console.log('读不到配置文件,请用命令行传地址。');
    }
}
apiBase = (apiBase || 'http://127.0.0.1:50325').replace(/\/+$/, '');
profileId = profileId || '';
apiKey = apiKey || '';

console.log('');
console.log('========== 环境信息 ==========');
console.log('接口地址  :' + apiBase);
console.log('环境编号  :' + (profileId || '(空)'));
console.log('接口密钥  :' + (apiKey ? '已填,长度 ' + apiKey.length : '(空)'));
console.log('Node 版本 :' + process.version);
// 代理环境变量:某些代理会对未认证请求回 401,看起来就像 AdsPower 拒绝了你
const proxyVars = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];
const setProxies = proxyVars.filter((v) => process.env[v]);
console.log('代理环境变量:' + (setProxies.length ? setProxies.map((v) => v + '=' + process.env[v]).join(' | ') : '(未设置)'));

/** 发一个只读请求,把状态码 / 全部响应头 / 响应体原文都打出来 */
async function probe(label, url, withKey) {
    console.log('');
    console.log('---------- ' + label + ' ----------');
    console.log('GET ' + url + (withKey && apiKey ? '   [带 Authorization: Bearer]' : '   [不带认证头]'));
    const headers = withKey && apiKey ? { Authorization: 'Bearer ' + apiKey } : {};
    try {
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
        console.log('状态码:' + res.status + ' ' + res.statusText);
        console.log('响应头:');
        for (const [k, v] of res.headers.entries()) {
            console.log('    ' + k + ': ' + v);
        }
        const text = await res.text();
        console.log('响应体(前 500 字):');
        console.log('    ' + (text.slice(0, 500) || '(空)'));
        // 响应体像不像 AdsPower 的 JSON?不像就说明拒绝你的另有其人
        const looksJson = text.trim().startsWith('{');
        if (res.status === 401) {
            console.log(
                looksJson
                    ? '  ⟹ 401 且响应体是 JSON:多半确实是 AdsPower 在要认证。'
                    : '  ⟹ 401 但响应体不是 JSON:拒绝你的很可能**不是 AdsPower**(代理 / 安全软件 / 该端口上是别的程序)。'
            );
        }
        return { status: res.status, text };
    } catch (e) {
        console.log('请求失败:' + e.message);
        return { status: 0, err: e.message };
    }
}

console.log('');
console.log('========== 逐项探测 ==========');
console.log('(每项之间隔 1.2 秒,避开接口限速)');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ① 根路径:AdsPower 正常时这里会回 Not Found,能证明「端口上确实有它在听」
await probe('① 根路径(正常应回 Not Found 之类)', apiBase + '/', false);
await sleep(1200);

// ② 状态接口:官方用于检查接口是否就绪
await probe('② 状态接口 /status', apiBase + '/status', false);
await sleep(1200);
await probe('③ 状态接口 /api/v1/status', apiBase + '/api/v1/status', false);
await sleep(1200);

// ④ 真正要用的启动接口:不带认证头
if (profileId) {
    await probe(
        '④ 启动接口(不带认证头)',
        apiBase + '/api/v1/browser/start?user_id=' + encodeURIComponent(profileId) + '&open_tabs=1',
        false
    );
    await sleep(1200);
    if (apiKey) {
        await probe(
            '⑤ 启动接口(带认证头)',
            apiBase + '/api/v1/browser/start?user_id=' + encodeURIComponent(profileId) + '&open_tabs=1',
            true
        );
        await sleep(1200);
    }
    // ⑥ 换 serial_number 再试:填的若是列表序号而非环境编号,这条会通
    await probe(
        '⑥ 启动接口(改用 serial_number,验证填的是不是「序号」)',
        apiBase + '/api/v1/browser/stop?serial_number=' + encodeURIComponent(profileId),
        !!apiKey
    );
    await sleep(1200);
}

// ⑦ 换主机名写法:localhost 与官方域名,排除解析问题
const port = apiBase.split(':').pop();
await probe('⑦ 换 localhost 写法', 'http://localhost:' + port + '/status', false);
await sleep(1200);
await probe('⑧ 换官方域名写法', 'http://local.adspower.net:' + port + '/status', false);

console.log('');
console.log('========== 诊断完成 ==========');
console.log('把以上完整输出发回,即可定位是谁在拒绝、以及环境编号填的对不对。');
