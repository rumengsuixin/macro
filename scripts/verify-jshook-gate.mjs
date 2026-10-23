// 「只开 jsHooks 时探针不生效」修复自检。
// 背景:main.ts 回放前用一张支路清单判定「要不要把 request-rules 交给 runner」,清单漏了 jsHooks,
// 导致总闸关、只开 jsHooks 时规则传不进去、探针不注入。现判定收口到 activeReplaySections(纯函数)。
//
// 验证三块:
//   ① 纯逻辑(离线):除 jsHooks 外,新判定与旧清单在全部组合上逐支路一致(零回归);只开 jsHooks 时新判定放行。
//   ② 端到端(专用测试页 jshook-test-server.mjs):旧判定下复现「抓不到」;新判定下抓得到;
//      全关(模板默认 jsHooks.enabled:false)仍不注入探针(对不用它的人零影响)。
//   ③ 中途热开:开跑时没装探针 → 不再谎报「已启用」而是明确提示本轮抓不到;开跑时已装探针 → 照常启用并抓到之后的调用。
//
// 用法:npm run build 后 node scripts/verify-jshook-gate.mjs
//   本机缺 headless_shell 时前置 PLAYWRIGHT_BROWSERS_PATH=<repo>/build/ms-playwright
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { startJsHookTestServer } from './jshook-test-server.mjs';

process.env.MACRO_HEADLESS ??= '1';
const require = createRequire(import.meta.url);
const { MacroRunner } = require('../dist/core/macro-runner.js');
const { activeReplaySections, sectionEnabled } = require('../dist/core/request-rewrite.js');
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

// 自检自己的输出走 stdout 直写;runner 的日志经 console 输出,下面拦下来供断言,不刷屏
const out = (s) => process.stdout.write(`${s}\n`);
let logs = [];
console.log = (...a) => logs.push(a.join(' '));
console.error = (...a) => logs.push(a.join(' '));

let failed = 0;
function assert(cond, msg) {
    if (cond) {
        out(`  ✅ ${msg}`);
    } else {
        out(`  ❌ ${msg}`);
        failed += 1;
    }
}

// ---------- ① 纯逻辑 ----------
out('\n① 纯逻辑:新判定 vs 修复前的支路清单');

const LIST_BRANCHES = ['rules', 'resends', 'responseRules', 'requestHeaderRules', 'blocks', 'dumps', 'bodyReplaces'];

// 修复前 main.ts 的清单原样搬来作对照(逐支路 + 总判定)
function oldGate(cfg) {
    const per = {};
    for (const b of LIST_BRANCHES) {
        per[b] = cfg.enabled && sectionEnabled(cfg, b) && (cfg[b]?.length ?? 0) > 0;
    }
    per.record = cfg.record?.enabled === true;
    return { per, pass: Object.values(per).some(Boolean) };
}

const configs = [];
for (const enabled of [true, false]) {
    for (const b of LIST_BRANCHES) {
        for (const hasRules of [true, false]) {
            for (const sectionOff of [true, false]) {
                for (const record of [true, false]) {
                    for (const jsHooks of [undefined, { enabled: false, rules: [] }]) {
                        const cfg = { enabled, rules: [] };
                        if (hasRules) {
                            cfg[b] = [{ urlPattern: '*' }];
                        }
                        if (sectionOff) {
                            cfg.sections = { [b]: false };
                        }
                        cfg.record = { enabled: record };
                        if (jsHooks) {
                            cfg.jsHooks = jsHooks;
                        }
                        configs.push(cfg);
                    }
                }
            }
        }
    }
}
// 再加几组多支路同时有规则的
configs.push({ enabled: true, rules: [{}], resends: [{}], blocks: [{}], record: { enabled: true } });
configs.push({ enabled: true, rules: [{}], resends: [{}], sections: { rules: false, resends: false } });

let mismatch = 0;
for (const cfg of configs) {
    const old = oldGate(cfg);
    const now = activeReplaySections(cfg);
    const sameEach = [...LIST_BRANCHES, 'record'].every((b) => old.per[b] === now.has(b));
    if (!sameEach || old.pass !== now.size > 0 || now.has('jsHooks')) {
        mismatch += 1;
        out(`    不一致:${JSON.stringify(cfg)}`);
    }
}
assert(mismatch === 0, `jsHooks 未开启的 ${configs.length} 种组合:逐支路判定与总判定都和修复前一字不差`);

const onlyJs = { enabled: false, rules: [], record: { enabled: false }, jsHooks: { enabled: true, rules: [] } };
assert(oldGate(onlyJs).pass === false, '复现:修复前的清单对「只开 jsHooks」判为不放行');
assert(activeReplaySections(onlyJs).has('jsHooks'), '修复后:「只开 jsHooks」判为放行');
const onlyJsWithSections = { ...onlyJs, enabled: true, sections: { rules: false } };
assert(activeReplaySections(onlyJsWithSections).has('jsHooks'), 'jsHooks 不受总闸与分闸影响');

// ---------- ② ③ 端到端 ----------
const { server, state, url } = await startJsHookTestServer(0);
out(`\n专用测试页:${url}`);

const JS_RULES = [{ urlPattern: '*', apis: ['fetch', 'btoa'], hookPaths: ['mySign'] }];

function readEntries(dumpsDir) {
    return fs
        .readdirSync(dumpsDir)
        .filter((f) => f.startsWith('jshook-index-') && f.endsWith('.jsonl'))
        .flatMap((f) =>
            fs
                .readFileSync(path.join(dumpsDir, f), 'utf-8')
                .split('\n')
                .filter((l) => l.trim())
                .map((l) => JSON.parse(l))
        );
}
// 自定义签名函数被调用时传入的 tag(onload / delayed)
function signedTags(entries) {
    return entries
        .filter((e) => e.api === 'custom:mySign' && typeof e.input === 'string')
        .map((e) => (e.input.includes('"delayed"') ? 'delayed' : e.input.includes('"onload"') ? 'onload' : '?'));
}

/**
 * 跑一次回放。requestRules = 交给 runner 的规则(模拟 main.ts 判定后的结果,undefined = 没交);
 * hotUpdate = 页面打开后(延时调用发生前)热推的新规则。
 */
async function runCase(label, requestRules, hotUpdate) {
    const dumpsDir = fs.mkdtempSync(path.join(os.tmpdir(), `macro-jsgate-${label}-`));
    const timelinesDir = fs.mkdtempSync(path.join(os.tmpdir(), `macro-jsgate-tl-${label}-`));
    fs.mkdirSync(path.join(root, 'errors'), { recursive: true });
    const runner = new MacroRunner(
        path.join(root, 'errors'),
        undefined,
        undefined,
        requestRules ? { requestRules } : {},
        undefined,
        timelinesDir,
        dumpsDir
    );
    const macro = {
        name: `jshook-gate-${label}`,
        version: 1,
        steps: [
            { type: 'goto', url },
            { type: 'waitForSelector', selector: '#done', timeout: 15000 },
        ],
    };
    logs = [];
    const hitsBefore = state.pageHits;
    const running = runner.run(macro);
    if (hotUpdate) {
        // 等页面真被打开,再留 300ms 让加载时那次调用走完;延时调用在 2500ms 后才发生
        const t0 = Date.now();
        while (state.pageHits === hitsBefore && Date.now() - t0 < 15000) {
            await new Promise((r) => setTimeout(r, 50));
        }
        await new Promise((r) => setTimeout(r, 300));
        runner.updateRequestRules(hotUpdate);
    }
    let result;
    try {
        result = await Promise.race([
            running,
            new Promise((_, reject) => setTimeout(() => reject(new Error('自检硬超时(40s)')), 40000)),
        ]);
    } catch (err) {
        out(`  ❌ [${label}] 回放异常:${err.message}`);
        failed += 1;
        return null;
    }
    await new Promise((r) => setTimeout(r, 400)); // 给 exposeBinding 回调落盘留余量
    const entries = readEntries(dumpsDir);
    const caseLogs = logs.slice();
    fs.rmSync(dumpsDir, { recursive: true, force: true });
    fs.rmSync(timelinesDir, { recursive: true, force: true });
    assert(result && result.ok === true, `[${label}] 回放成功`);
    return { entries, tags: signedTags(entries), logs: caseLogs };
}

const hasLog = (r, s) => r.logs.some((l) => l.includes(s));
const INJECTED = '已注入主世界抓取脚本';
const NO_PATCH = '中途开启无法补装';
const ENABLED = 'JS Hook 探针:已启用';

out('\n② 端到端:开跑前就只开 jsHooks');
{
    const r = await runCase('修复前', oldGate(onlyJs).pass ? onlyJs : undefined);
    if (r) {
        assert(r.entries.length === 0 && !hasLog(r, INJECTED), '[修复前] 复现:探针未注入,一条都没抓到');
    }
}
{
    const cfg = { ...onlyJs, jsHooks: { enabled: true, rules: JS_RULES } };
    const r = await runCase('修复后', activeReplaySections(cfg).size > 0 ? cfg : undefined);
    if (r) {
        assert(hasLog(r, INJECTED), '[修复后] 探针已注入');
        assert(r.tags.includes('onload') && r.tags.includes('delayed'), `[修复后] 两次签名调用都抓到(实际 ${JSON.stringify(r.tags)})`);
        assert(r.entries.some((e) => e.api === 'fetch'), '[修复后] fetch 也抓到');
    }
}
{
    // 首次运行生成的模板:jsHooks 段在、但 enabled:false,其余全关
    const cfg = { enabled: false, rules: [], record: { enabled: false }, jsHooks: { enabled: false, rules: JS_RULES } };
    const r = await runCase('全关', activeReplaySections(cfg).size > 0 ? cfg : undefined);
    if (r) {
        assert(!hasLog(r, INJECTED) && r.entries.length === 0, '[全关] 模板默认配置下仍不注入探针(行为不变)');
    }
}

out('\n③ 中途热开 jsHooks');
{
    // 开跑时开着 record、没有 jsHooks 段 → 探针没装;中途热开
    const start = { enabled: false, rules: [], record: { enabled: true } };
    const r = await runCase('开跑时无探针', start, { ...start, jsHooks: { enabled: true, rules: JS_RULES } });
    if (r) {
        assert(hasLog(r, NO_PATCH), '[开跑时无探针] 明确提示「中途开启无法补装,本轮抓不到」');
        assert(!hasLog(r, ENABLED), '[开跑时无探针] 不再谎报「已启用」');
        assert(r.entries.length === 0, '[开跑时无探针] 确实没抓到(与提示一致)');
    }
}
{
    // 开跑时 jsHooks 段在但 enabled:false(record 开着使规则传入)→ 探针已装、只是不落盘;中途热开
    const start = { enabled: false, rules: [], record: { enabled: true }, jsHooks: { enabled: false, rules: JS_RULES } };
    const r = await runCase('开跑时已装探针', start, { ...start, jsHooks: { enabled: true, rules: JS_RULES } });
    if (r) {
        assert(hasLog(r, ENABLED) && !hasLog(r, NO_PATCH), '[开跑时已装探针] 正常提示「已启用」,不误报');
        assert(
            r.tags.includes('delayed') && !r.tags.includes('onload'),
            `[开跑时已装探针] 抓到开启之后的调用、开启之前的不落盘(实际 ${JSON.stringify(r.tags)})`
        );
    }
}

server.close();
if (failed > 0) {
    out(`\n❌ 未通过 ${failed} 项`);
    process.exit(1);
}
out('\n✅ 全部通过');
process.exit(0);
