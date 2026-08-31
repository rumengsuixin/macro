// adspower-attach provider 自检:接管**已打开**的环境,且绝不动它。
//
// 需要真实 AdsPower 客户端在跑,并且**手动打开至少一个环境**(本脚本不会替你打开 —— 那正是它要证明的事)。
// 全程只调本地 API 查状态 + 连一次 CDP 读版本号,不访问任何站点、不消耗账号凭证。
//
// 断言:
//   ① 环境已开时能拿到 CDP 端点,且端点真的连得上(不是拿到个字符串就算数)
//   ② 指定一个不存在/没开的编号 → 抛**可读中文错误**,而不是崩溃、更不是偷偷替用户启动
//   ③ stop() 之后环境**仍在运行** —— 这是整个 provider 的安全底线:
//      我们接管的是用户正在用的浏览器,无权关闭它
//   ④ 即使配置里写了 closeOnFinish=true,③ 依然成立(该开关只对自启型 provider 有意义)
import { startExternalBrowser } from '../dist/core/browser-providers/index.js';
import { resolveApiBase } from '../dist/core/browser-providers/adspower.js';

const apiBase = resolveApiBase('');

// ⚠ 观测代码必须和被观测者守同一条规矩。
// 首轮实测踩过:这里直接 fetch、不等限速,AdsPower 回了限速错误({code:-1}, 没有 data),
// 而下面若写成 `j?.data?.list || []` 就会把「被限速」静默读成「一个环境都没在跑」,
// 于是断言反过来诬告 provider「凭空启动了环境」。所以两件事都得做:
//   · 调用前留够 1 次/秒的间隔(AdsPower 本地 API 的硬限制)
//   · code!=0 一律抛错,绝不降级成空列表
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = async (p) => {
    await sleep(1200);
    const r = await fetch(apiBase + p);
    const j = await r.json();
    if (j?.code !== 0) {
        throw new Error('本地 API 查询失败(code=' + j?.code + '):' + (j?.msg || '无信息'));
    }
    return j;
};
const runningIds = async () => {
    const j = await q('/api/v1/browser/local-active');
    return (j.data?.list || []).map((x) => x.user_id).filter(Boolean);
};

console.log('[接口] ' + apiBase);
const before = await runningIds();
console.log('[前置] 当前运行中的环境:' + (before.join('、') || '(无)'));
if (before.length === 0) {
    console.log('\n⚠ 没有正在运行的环境,本自检需要你先在 AdsPower 客户端手动打开一个环境。');
    console.log('  (这正是该 provider 的设计:它不会替你启动。)');
    process.exit(0);
}

let pass = 0;
let fail = 0;
const check = (ok, label, extra) => {
    console.log('  ' + (ok ? '✔' : '✘') + ' ' + label + (extra ? ' —— ' + extra : ''));
    if (ok) pass++;
    else fail++;
};

// ── ① 接管 + 端点真的可用 ────────────────────────────────────────────
console.log('\n【①】不指定编号,接管本机唯一运行中的环境');
let launched = null;
try {
    launched = await startExternalBrowser({
        provider: 'adspower-attach',
        apiBase: '',
        profileId: before.length === 1 ? '' : before[0], // 多个环境时必须指定,否则按设计会报错
        apiKey: '',
        closeOnFinish: true, // 故意打开,用于断言 ④
    });
    check(!!launched.wsEndpoint, '拿到 CDP 端点', launched.wsEndpoint);
} catch (e) {
    check(false, '接管失败', e.message.split('\n')[0]);
}

if (launched) {
    // 端点不能只是「有个字符串」,得真连得上。用 CDP 的 HTTP 边车读版本号,最轻量。
    try {
        const m = /^ws:\/\/([^/]+)\//.exec(launched.wsEndpoint);
        const ver = await (await fetch('http://' + m[1] + '/json/version')).json();
        check(!!ver.Browser, '端点真实可连', ver.Browser);
    } catch (e) {
        check(false, '端点连不上', e.message.slice(0, 60));
    }
}

// ── ② 不存在的编号 → 可读中文错误,且不代启动 ─────────────────────────
console.log('\n【②】指定一个不存在的环境编号');
const idsBeforeBogus = await runningIds();
try {
    await startExternalBrowser({
        provider: 'adspower-attach',
        apiBase: '',
        profileId: 'zzz_not_exist_0001',
        apiKey: '',
        closeOnFinish: false,
    });
    check(false, '本该报错却成功了');
} catch (e) {
    const msg = e.message;
    check(/没有在运行|无法接管/.test(msg), '抛出可读中文错误', msg.split('\n')[0]);
    check(/不会替你启动|不会替你/.test(msg), '提示里说清了「不代启动」并给出下一步');
}
const idsAfterBogus = await runningIds();
check(
    idsAfterBogus.length === idsBeforeBogus.length,
    '查询失败没有凭空启动任何环境',
    idsBeforeBogus.length + ' → ' + idsAfterBogus.length
);

// ── ③④ stop() 是空操作,环境必须还活着 ────────────────────────────────
console.log('\n【③④】调用 stop()(配置里 closeOnFinish=true)');
if (launched) {
    await launched.stop();
    await new Promise((r) => setTimeout(r, 2000));
    const after = await runningIds();
    console.log('  stop() 后运行中的环境:' + (after.join('、') || '(无)'));
    check(after.length === before.length, '环境数量未变 —— 用户的浏览器没被我们关掉', before.length + ' → ' + after.length);
    check(
        before.every((id) => after.includes(id)),
        'closeOnFinish=true 也不生效(该开关只属于自启型 provider)'
    );
}

console.log('\n────────── 结论 ──────────');
console.log('  通过 ' + pass + ' 项,失败 ' + fail + ' 项');
if (fail === 0) {
    console.log('✔ 接管型 provider 行为正确:连得上、不代启动、不关用户的浏览器。');
} else {
    console.log('✘ 有断言未通过,见上。');
}
process.exit(fail === 0 ? 0 : 1);
