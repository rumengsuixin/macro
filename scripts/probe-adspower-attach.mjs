// AdsPower「只接入、不启动」可行性探测(只读,不启动/不关闭任何环境,不加载环境 cookie)。
//
// 要验证的核心事实:能否**不调 /browser/start** 就拿到一个已在运行环境的 CDP 端点。
// 若能,则「旁路监听」不必再走「启动环境 → 接管 → finally 关掉环境」那条会打断用户的路:
//   /api/v1/browser/local-active  列出本机所有已打开的环境(user_id + ws + debug_port)
//   /api/v1/browser/active?user_id=X  查单个环境状态,Active 时同样返回 ws.puppeteer
// 两者都是查询类接口,不会启动环境、不加载登录态,故不消耗 cookie。
//
// 用法:
//   1. 先在 AdsPower 客户端里**手动打开**一个环境(模拟「用户正在用浏览器」)
//   2. node scripts/probe-adspower-attach.mjs [接口地址] [环境编号] [密钥]
//      地址留空则自动探测 local_api 文件
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function discoverApiBase() {
    const home = os.homedir();
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const tail = path.join('adspower_global', 'cwd_global', 'source', 'local_api');
    for (const f of [
        path.join(appData, tail),
        path.join(home, '.config', tail),
        path.join(home, 'Library', 'Application Support', tail),
    ]) {
        try {
            const raw = fs.readFileSync(f, 'utf-8').trim();
            const m = /^https?:\/\/([^:/]+)(?::(\d+))?/i.exec(raw);
            if (m) {
                console.log(`[探测] 从 local_api 文件读到端口 ${m[2] || '80'}(原文 ${raw})`);
                return `http://127.0.0.1:${m[2] || '80'}`;
            }
        } catch {
            /* 试下一个 */
        }
    }
    return 'http://127.0.0.1:50325';
}

const apiBase = (process.argv[2] || discoverApiBase()).replace(/\/+$/, '');
const profileId = process.argv[3] || '';
const apiKey = process.argv[4] || '';
const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

console.log(`\n接口地址:${apiBase}`);
console.log(`环境编号:${profileId || '(未指定,只跑 local-active)'}`);
console.log('本脚本只发查询请求 —— 不会启动、不会关闭任何环境。\n');

async function get(label, pathAndQuery) {
    const url = `${apiBase}${pathAndQuery}`;
    console.log(`──────── ${label} ────────`);
    console.log(`GET ${url}`);
    try {
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
        const text = await res.text();
        console.log(`HTTP ${res.status}`);
        let json = null;
        try {
            json = JSON.parse(text);
        } catch {
            /* 非 JSON */
        }
        if (json) {
            console.log(JSON.stringify(json, null, 2).slice(0, 2000));
        } else {
            console.log(text.slice(0, 800));
        }
        console.log('');
        return json;
    } catch (e) {
        console.log(`连接失败:${e.message}`);
        console.log('  → AdsPower 客户端没启动?端口不对?详见 scripts/diagnose-adspower.mjs\n');
        return null;
    }
}

// ① 列出本机所有已打开的环境 —— 这是「发现用户正开着什么」的入口
const localActive = await get('① /api/v1/browser/local-active(列出本机所有已打开环境)', '/api/v1/browser/local-active');

const list = localActive?.data?.list;
if (Array.isArray(list) && list.length > 0) {
    console.log(`✔ 本机有 ${list.length} 个已打开的环境:`);
    for (const it of list) {
        console.log(
            `   user_id=${it.user_id}  debug_port=${it.debug_port}  ws.puppeteer=${it?.ws?.puppeteer || '(无)'}`
        );
    }
    console.log('\n★ 关键结论:不调 /browser/start 就拿到了 CDP 端点 → 可以「只接入不启动」。\n');
} else if (localActive) {
    console.log('本机当前没有已打开的环境。请先在 AdsPower 客户端手动打开一个环境再跑本脚本。\n');
}

// ② 单环境状态查询
if (profileId) {
    const act = await get(
        `② /api/v1/browser/active?user_id=${profileId}(查单个环境状态)`,
        `/api/v1/browser/active?user_id=${encodeURIComponent(profileId)}`
    );
    const st = act?.data?.status;
    if (st) {
        console.log(`环境 ${profileId} 状态:${st}`);
        if (st === 'Active') {
            console.log(`  ws.puppeteer = ${act?.data?.ws?.puppeteer || '(未返回)'}`);
            console.log('  ★ 已在运行且给出了 CDP 端点 → 直接连即可,无需 start。\n');
        } else {
            console.log('  环境未运行。旁路监听在这种情况下需要另行决定:');
            console.log('    · 要么提示用户先打开它(明示,不偷偷启动)');
            console.log('    · 要么显式征得同意后调 start(那才是「启动环境」语义)\n');
        }
    }
}

// ③ 如果拿到了端点,顺手验证 CDP 真的可连(仍然只读:只问版本和 target 列表)
const firstWs = list?.[0]?.ws?.puppeteer;
const firstPort = list?.[0]?.debug_port;
if (firstPort) {
    console.log('──────── ③ 验证该端点的 CDP 可读性(只读:/json/version 与 target 列表) ────────');
    try {
        const v = await (await fetch(`http://127.0.0.1:${firstPort}/json/version`, { signal: AbortSignal.timeout(8000) })).json();
        console.log(`  浏览器内核:${v.Browser}`);
        console.log(`  UA:${(v['User-Agent'] || '').slice(0, 110)}`);
        const targets = await (await fetch(`http://127.0.0.1:${firstPort}/json/list`, { signal: AbortSignal.timeout(8000) })).json();
        const pages = targets.filter((t) => t.type === 'page');
        console.log(`  当前 target:${targets.length} 个(其中 page ${pages.length} 个)`);
        for (const p of pages.slice(0, 8)) {
            console.log(`    · [${p.type}] ${(p.title || '').slice(0, 40)} — ${(p.url || '').slice(0, 70)}`);
        }
        console.log('\n  ★ 能列出用户当前开着的页面 → 旁路观察的入口已通。');
        console.log('  (本脚本到此为止,不 attach、不注入、不改任何东西。)\n');
    } catch (e) {
        console.log(`  CDP 端点连接失败:${e.message}`);
        console.log('  可能该环境已关闭,或调试端口只绑回环且被占用。\n');
    }
} else if (firstWs) {
    console.log(`(拿到 ws 端点但无 debug_port,跳过 HTTP 探测:${firstWs})\n`);
}

console.log('探测结束。全程未启动/未关闭任何环境,未加载任何登录态。');
