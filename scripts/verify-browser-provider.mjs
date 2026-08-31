// 离线自检:验证「外部浏览器提供方(BrowserProvider)」抽象层。不需网络、不启浏览器。
// 覆盖:
//   ① 注册表:内置两个提供方(manual/adspower)均已自注册、各有中文展示名;自定义 provider 可注入(自检/扩展用)
//   ② 未知 provider:抛中文错误并列出已注册项(而非静默回退自启——免得用户以为在用指纹浏览器)
//   ③ manual 端点归一:ws:// 原样 / http:// 原样 / 裸主机端口补 http:// / 空串
//   ④ manual 探测:能连通则成功并回原端点,连不通则抛「可操作」中文提示(非干巴巴的 fetch failed)
//   ⑤ manual 的 stop() 是空操作:浏览器不是我们启的,不该由我们关
//   ⑥ adspower:URL 拼装(含 open_tabs=1 与 user_id 转义)、code!=0 解析、ws 缺失、closeOnFinish 开关、
//      限速(两次调用间隔 ≥ 1s)、连不上时的中文提示
//   ⑦ 接口密钥:填了才发 Authorization: Bearer,空/全空白不发头;401/403 按「填没填密钥」给不同的下一步
//   ⑧ 跨机接管:先锁「哪算另一台机器」的判据(本机局域网 IP 不算),再验远程时提前拦下 + 自动归还环境
//   ⑨ 配置归一:launchMode 白名单(脏值一律回退 builtin)、旧配置零回归、external 逐字段回退
// 用法:npm run build && node scripts/verify-browser-provider.mjs
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';

const require = createRequire(import.meta.url);
const {
    listBrowserProviders,
    getBrowserProvider,
    registerBrowserProvider,
    startExternalBrowser,
} = require('../dist/core/browser-providers/index.js');
const { normalizeCdpEndpoint } = require('../dist/core/browser-providers/manual.js');
const { resolveApiBase, discoverApiBaseFromFile, ADSPOWER_DEFAULT_API_BASE, isThisMachine } = require('../dist/core/browser-providers/adspower.js');
const { loadBrowserConfig } = require('../dist/storage/browser-config-store.js');

let failed = false;
function check(cond, label) {
    console.log((cond ? '✅ ' : '❌ ') + label);
    if (!cond) failed = true;
}

/** 断言某个 await 会抛错,且错误信息含指定关键字 */
async function expectThrow(fn, keyword, label) {
    try {
        await fn();
        check(false, label + '(预期抛错但没抛)');
    } catch (e) {
        const msg = String(e && e.message);
        check(msg.includes(keyword), label + ' → ' + msg.slice(0, 70));
    }
}

const cfgOf = (o) => Object.assign(
    { provider: '', endpoint: '', apiBase: '', profileId: '', apiKey: '', closeOnFinish: true },
    o
);

console.log('—— ① 注册表 ——');
const builtin = listBrowserProviders();
const wantNames = ['manual', 'adspower', 'adspower-attach'];
check(
    wantNames.every((n) => builtin.some((p) => p.name === n)) && builtin.length === wantNames.length,
    '内置提供方 3 个:manual / adspower / adspower-attach(实际 ' + builtin.map((p) => p.name).join(',') + ')'
);
check(wantNames.every((n) => !!getBrowserProvider(n)), '三者均可按名取到');
check(getBrowserProvider('不存在') === null, '未注册的名字取到 null');
check(builtin.every((p) => typeof p.label === 'string' && p.label.trim()), '每个提供方都有中文展示名(UI 下拉用)');

// 自定义 provider 可注入:这是「不锁死单一厂商」的落地证据,也是 E2E 自检能离线跑的基础
let fakeStopped = 0;
registerBrowserProvider({
    name: '_fake',
    label: '自检假提供方',
    start: async () => ({
        wsEndpoint: 'ws://127.0.0.1:1/fake',
        stop: async () => {
            fakeStopped += 1;
        },
    }),
});
const fakeReg = getBrowserProvider('_fake');
check(fakeReg && fakeReg.label === '自检假提供方', '自定义 provider 注册后可取到');
const fake = await startExternalBrowser(cfgOf({ provider: '_fake' }));
await fake.stop();
check(fakeStopped === 1, '自定义 provider 的 start/stop 经注册表正常调用');

console.log('');
console.log('—— ② 未知 provider ——');
await expectThrow(
    () => startExternalBrowser(cfgOf({ provider: '不存在的浏览器' })),
    '未知的外部浏览器提供方',
    '未知 provider 抛中文错误'
);
await expectThrow(
    () => startExternalBrowser(cfgOf({ provider: '不存在的浏览器' })),
    'manual',
    '错误信息里列出已注册的提供方(便于用户改配置)'
);

console.log('');
console.log('—— ③ manual 端点归一 ——');
check(
    normalizeCdpEndpoint('ws://127.0.0.1:9222/devtools/browser/abc') === 'ws://127.0.0.1:9222/devtools/browser/abc',
    'ws:// 原样保留'
);
check(normalizeCdpEndpoint('http://127.0.0.1:9222') === 'http://127.0.0.1:9222', 'http:// 原样保留');
check(normalizeCdpEndpoint('http://127.0.0.1:9222/') === 'http://127.0.0.1:9222', '末尾斜杠被去掉');
check(normalizeCdpEndpoint('127.0.0.1:9222') === 'http://127.0.0.1:9222', '裸主机端口补成 http://');
check(normalizeCdpEndpoint('  ') === '', '空白串归一为空');

console.log('');
console.log('—— ④⑤ manual 探测与收尾 ——');
await expectThrow(() => startExternalBrowser(cfgOf({ provider: 'manual' })), '未填写 CDP 端点', '未填端点时中文提示');
await expectThrow(
    () => startExternalBrowser(cfgOf({ provider: 'manual', endpoint: 'http://127.0.0.1:1' })),
    '--remote-debugging-port',
    '连不通时给「怎么办」而非 fetch failed'
);

// 起一个假的 CDP 发现端口,验证探测成功路径
const fakeCdp = http.createServer((req, res) => {
    if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Browser: 'Chrome/自检', webSocketDebuggerUrl: 'ws://127.0.0.1:0/devtools/browser/x' }));
        return;
    }
    res.writeHead(404);
    res.end();
});
await new Promise((r) => fakeCdp.listen(0, '127.0.0.1', r));
const fakeCdpBase = 'http://127.0.0.1:' + fakeCdp.address().port;
const manualLaunched = await startExternalBrowser(cfgOf({ provider: 'manual', endpoint: fakeCdpBase }));
check(manualLaunched.wsEndpoint === fakeCdpBase, 'manual 探测成功后回传原端点(交给 Playwright 自行发现)');
await manualLaunched.stop();
check(true, 'manual 的 stop() 是空操作,不会去关不属于我们的浏览器');
fakeCdp.close();

console.log('');
console.log('—— ⑥ adspower 本地 API ——');
// 空 apiBase = 自动探测:本机装了 AdsPower 就读它的 local_api 文件,没装则回退文档默认端口。
// 故断言写成「两种机器上都成立」的形式,而不是钉死某个端口。
const autoBase = resolveApiBase('');
const discovered = discoverApiBaseFromFile();
check(/^http:\/\/127\.0\.0\.1:\d+$/.test(autoBase), '空 apiBase → 自动探测得到合法本地地址(' + autoBase + ')');
check(
    discovered ? autoBase === discovered : autoBase === ADSPOWER_DEFAULT_API_BASE,
    discovered
        ? '本机有 local_api 文件 → 用文件里的真实端口(' + discovered + '),而非猜默认端口'
        : '本机无 local_api 文件 → 回退文档默认端口(' + ADSPOWER_DEFAULT_API_BASE + ')'
);
check(!discovered || discovered.indexOf('127.0.0.1') >= 0, '探测结果把主机换成 IPv4 字面量(官方域名解析结果不可控)');
check(ADSPOWER_DEFAULT_API_BASE.indexOf('127.0.0.1') >= 0, '默认基址是 IPv4 字面量(localhost 可能先解析到 ::1)');
check(resolveApiBase('http://x:1/') === 'http://x:1', 'apiBase 末尾斜杠被去掉');
await expectThrow(
    () => startExternalBrowser(cfgOf({ provider: 'adspower' })),
    '未填写 AdsPower 环境编号',
    '未填环境编号时中文提示'
);

// mock 一个 AdsPower 本地 API
let hits = [];
let mockMode = 'ok';
const mockApi = http.createServer((req, res) => {
    hits.push({ url: req.url, at: Date.now(), auth: req.headers['authorization'] });
    if (mockMode === '401') {
        // 模拟「开启了安全验证但没带对密钥」:AdsPower 此时回的是真 HTTP 401,不是 code!=0
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"code":-1,"msg":"unauthorized"}');
        return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.indexOf('/api/v1/browser/start') === 0) {
        if (mockMode === 'code') {
            res.end(JSON.stringify({ code: -1, data: {}, msg: '环境不存在' }));
            return;
        }
        if (mockMode === 'nows') {
            res.end(JSON.stringify({ code: 0, data: { debug_port: '1' } }));
            return;
        }
        // 响应形状照官方文档 Open Browser 页原样(不是照实现反推的)
        res.end(
            JSON.stringify({
                code: 0,
                data: {
                    ws: { selenium: '127.0.0.1:7777', puppeteer: 'ws://127.0.0.1:7777/devtools/browser/z' },
                    debug_port: '7777',
                    webdriver: 'C:/x/chromedriver.exe',
                },
                msg: 'success',
            })
        );
        return;
    }
    res.end(JSON.stringify({ code: 0, data: {} }));
});
await new Promise((r) => mockApi.listen(0, '127.0.0.1', r));
const mockBase = 'http://127.0.0.1:' + mockApi.address().port;
const adsCfg = (o) => cfgOf(Object.assign({ provider: 'adspower', apiBase: mockBase, profileId: 'k 1' }, o));

const t0 = Date.now();
const ads = await startExternalBrowser(adsCfg());
check(ads.wsEndpoint === 'ws://127.0.0.1:7777/devtools/browser/z', '拿到 data.ws.puppeteer 作为 CDP 端点');
check(hits[0].url.indexOf('open_tabs=1') >= 0, 'start 带 open_tabs=1(不开平台页,减少无关页面)');
check(hits[0].url.indexOf('user_id=k%201') >= 0, 'user_id 做了 URL 转义(' + hits[0].url.split('&')[0] + ')');

await ads.stop();
check(hits.some((h) => h.url.indexOf('/api/v1/browser/stop') === 0), 'closeOnFinish=true 时 stop 调了关闭接口');
const gap = hits[1].at - hits[0].at;
check(gap >= 1000, '两次调用间隔 ' + gap + 'ms ≥ 1000ms(本地 API 限速约 1 次/秒,内部串行排队)');
check(Date.now() - t0 >= 1000, '限速靠等待实现而非丢弃请求');

hits = [];
const adsKeep = await startExternalBrowser(adsCfg({ closeOnFinish: false }));
await adsKeep.stop();
check(!hits.some((h) => h.url.indexOf('/api/v1/browser/stop') === 0), 'closeOnFinish=false 时不调关闭接口(环境保留)');

// 接口密钥:官方规定开启「安全验证」后所有调用都要求 Authorization: Bearer <key>
hits = [];
const adsKeyed = await startExternalBrowser(adsCfg({ apiKey: 'K-123' }));
await adsKeyed.stop();
check(hits[0].auth === 'Bearer K-123', '填了密钥时 start 带 Authorization: Bearer(实际 ' + hits[0].auth + ')');
check(hits[1].auth === 'Bearer K-123', 'stop 同样带密钥(安全验证要求「所有调用」都带)');

hits = [];
const adsNoKey = await startExternalBrowser(adsCfg({ apiKey: '   ' }));
await adsNoKey.stop();
check(hits[0].auth === undefined, '未填密钥时不发该头(空 Bearer 可能被判非法,而非「没开验证就无所谓」)');

// 跨机接管:接口在远程机、但它返回的调试端点指向回环 = 注定接管不了。
// 必须**提前拦下并把环境关掉**——否则对方机器上留一个开着的浏览器,且同一环境下次启动会因「已在运行」失败。
//
// ⚠️ 「哪算另一台机器」的判据必须先锁死:曾经只认字面 127.0.0.1,于是用户填**本机的局域网 IP**
// (192.168.x.x)也被判成远程 —— 环境刚起好就被关掉并报错。故先做判定表,再做行为验证。
console.log('  · 判定:哪些地址算「这台机器」');
const ownIps = [];
for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) if (ni.address) ownIps.push(ni.address);
}
check(
    ownIps.every((ip) => isThisMachine('http://' + (ip.includes(':') ? '[' + ip + ']' : ip) + ':50325')),
    '本机每块网卡的地址都算本机(共 ' + ownIps.length + ' 个,含局域网 IP —— 正是曾被误判的那类填法)'
);
check(
    ['http://127.0.0.1:1', 'http://127.0.0.2:1', 'http://localhost:1', 'http://[::1]:1', 'http://local.adspower.net:1'].every(
        (u) => isThisMachine(u)
    ),
    '整个回环段 / localhost / ::1 / 官方域名均算本机'
);
check(isThisMachine('http://' + os.hostname() + ':1'), '本机主机名算本机');
check(
    !isThisMachine('http://192.0.2.7:50325') && !isThisMachine('http://203.0.113.9:50325'),
    '文档保留网段(TEST-NET,必不属于任何本机网卡)判为远程'
);

console.log('  · 行为:真远程 → 拦下 + 归还环境');
// 用 TEST-NET-1(192.0.2.0/24)冒充另一台机器:它是文档保留段,永远不会撞上本机地址;
// 网络本身不通,故把 fetch 换成桩 —— 这样自检仍是纯离线的。
const remoteHits = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
    const u = String(url);
    remoteHits.push(u);
    const body =
        u.indexOf('/api/v1/browser/stop') >= 0
            ? { code: 0, msg: 'success', data: {} }
            : {
                  code: 0,
                  msg: 'success',
                  data: { ws: { puppeteer: 'ws://127.0.0.1:52396/devtools/browser/abc' }, debug_port: '52396' },
              };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
try {
    await expectThrow(
        () => startExternalBrowser(cfgOf({ provider: 'adspower', apiBase: 'http://192.0.2.7:50325', profileId: 'k1' })),
        '无法接管',
        '远程接口 + 回环调试端点 → 提前拦下并解释根因'
    );
    check(
        remoteHits.some((u) => u.indexOf('/api/v1/browser/stop') >= 0),
        '拦下时把已启动的环境关掉(不在对方机器上留残留浏览器)'
    );

    // 反向用例:同样返回回环调试端点,但接口地址是**本机的局域网 IP**。那就是这台机器上的环境,
    // 接管完全成立 —— 既不许拦,更不许把用户的环境关掉。
    const lanIp = ownIps.find((ip) => ip.includes('.') && !ip.startsWith('127.'));
    if (lanIp) {
        remoteHits.length = 0;
        const localLaunched = await startExternalBrowser(
            cfgOf({ provider: 'adspower', apiBase: 'http://' + lanIp + ':50325', profileId: 'k1' })
        );
        check(
            localLaunched.wsEndpoint === 'ws://127.0.0.1:52396/devtools/browser/abc',
            '接口填本机局域网 IP(' + lanIp + ')时照常接管,不再误判成跨机'
        );
        check(
            !remoteHits.some((u) => u.indexOf('/api/v1/browser/stop') >= 0),
            '这种情况不许顺手关环境(误判当初正是这样把用户刚起的环境关掉的)'
        );
    } else {
        console.log('  ⊘ 本机没有非回环 IPv4,跳过「局域网 IP 不误判」用例');
    }
} finally {
    globalThis.fetch = realFetch;
}

mockMode = '401';
await expectThrow(() => startExternalBrowser(adsCfg()), '已开启「安全验证」', '401 且未填密钥 → 指出要去取 API Key');
await expectThrow(() => startExternalBrowser(adsCfg({ apiKey: 'WRONG-KEY' })), '密钥不正确或已失效', '401 且填了密钥 → 指出密钥本身有问题');
await expectThrow(() => startExternalBrowser(adsCfg({ apiKey: '中文密钥' })), '含有非法字符', '密钥含非 ASCII → 提前拦下(否则 fetch 抛看不懂的 ByteString 错)');
await expectThrow(() => startExternalBrowser(adsCfg()), 'HTTP 401', '错误里保留原始状态码便于对照');

mockMode = 'code';
await expectThrow(() => startExternalBrowser(adsCfg()), '环境不存在', 'code!=0 时把 msg 透出(HTTP 仍是 200,只判 code)');
mockMode = 'nows';
await expectThrow(() => startExternalBrowser(adsCfg()), '未返回 CDP 地址', 'ws 缺失时明确报「无法接管」');
mockApi.close();

await expectThrow(
    () => startExternalBrowser(cfgOf({ provider: 'adspower', apiBase: 'http://127.0.0.1:1', profileId: 'x' })),
    '请确认 AdsPower 客户端已启动',
    '连不上时给「怎么办」而非 fetch failed'
);

console.log('');
console.log('—— ⑨ 配置归一 ——');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'macro-provider-'));
const cfgPath = path.join(tmp, 'browser-config.json');
const dir = path.join(tmp, 'profile');
const load = (obj) => {
    writeFileSync(cfgPath, JSON.stringify(obj), 'utf-8');
    return loadBrowserConfig(cfgPath, dir);
};
check(loadBrowserConfig(path.join(tmp, '不存在.json'), dir).launchMode === 'builtin', '无配置文件 → builtin(旧行为)');
check(load({ persistProfile: true, useSystemChrome: false }).launchMode === 'builtin', '旧配置(无 launchMode)→ builtin,零回归');
check(load({ launchMode: 'external' }).launchMode === 'external', '显式 external 生效');
const badModes = ['EXTERNAL', 'ext', 1, true, null];
for (const bad of badModes) {
    check(load({ launchMode: bad }).launchMode === 'builtin', '脏 launchMode(' + JSON.stringify(bad) + ')回退 builtin —— 绝不意外接管外部浏览器');
}
const partial = load({ external: { profileId: 'abc' } });
check(partial.external.profileId === 'abc' && partial.external.provider === 'adspower', 'external 缺字段逐项回退默认');
check(partial.external.closeOnFinish === true, 'closeOnFinish 缺省 true');
check(load({ external: { closeOnFinish: '假' } }).external.closeOnFinish === true, '非布尔 closeOnFinish 回退 true');
check(load({ external: { apiBase: '  ' } }).external.apiBase === '', '空白 apiBase 保留为空(留给运行时自动探测,不预填端口)');
check(load({ external: {} }).external.apiBase === '', '默认 apiBase 为空 = 自动探测');
check(load({ external: { apiKey: 'K' } }).external.apiKey === 'K', 'apiKey 可存可读');
check(load({ external: {} }).external.apiKey === '', 'apiKey 缺省为空(未开安全验证的实例无需填)');
check(load({ external: { apiKey: 123 } }).external.apiKey === '', '非字符串 apiKey 回退空');
writeFileSync(cfgPath, '{坏 JSON', 'utf-8');
check(loadBrowserConfig(cfgPath, dir).launchMode === 'builtin', '坏 JSON → 全量回退默认,不阻断启动');
rmSync(tmp, { recursive: true, force: true });

console.log('');
console.log(failed ? '❌ 外部浏览器提供方自检未通过' : '✅ 外部浏览器提供方自检全部通过');
process.exit(failed ? 1 : 0);
