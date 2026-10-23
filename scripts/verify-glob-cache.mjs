// 网址通配编译缓存自检(离线)。
// 背景:globToRegExp 每次调用都把规则写法重新编译成正则,而回放时每个请求都要把每条规则匹配一遍。
// 现按写法原文缓存编译结果。这里验证:匹配结果与修改前逐一一致、同一写法确实只编译一次、
// 共用实例反复 test 不串状态、各匹配函数结果不变,并实测提速。
//
// 用法:npm run build 后 node scripts/verify-glob-cache.mjs
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { globToRegExp, matchRule, matchBlockRule } = require('../dist/core/request-rewrite.js');

let failed = 0;
function assert(cond, msg) {
    console.log(`  ${cond ? '✅' : '❌'} ${msg}`);
    if (!cond) {
        failed += 1;
    }
}

// 修改前的实现原样搬来作对照
function oldGlobToRegExp(glob) {
    let out = '';
    for (let i = 0; i < glob.length; i += 1) {
        const c = glob[i];
        if (c === '\\' && i + 1 < glob.length) {
            out += glob[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            i += 1;
        } else if (c === '*') {
            out += '.*';
        } else if (c === '?') {
            out += '.';
        } else {
            out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
    }
    return new RegExp(`^${out}$`);
}

// ---------- 结果一致 ----------
console.log('\n① 匹配结果与修改前一致');
const crafted = [
    '*',
    '',
    'https://studio.youtube.com/youtubei/v1/upload/createvideo?alt=json',
    'https://studio.youtube.com/*',
    '*youtubei/v1/*',
    '*.png',
    'https://a.com/p?q=1',
    'https://a.com/p\\?q=1', // 转义的 ?
    'https://a.com/\\*', // 转义的 *
    'a\\', // 结尾单个反斜杠
    '(a)[b]{c}+^$|.',
    'https://中文.com/路径/*',
    '??',
];
const alphabet = ['a', 'b', '/', '.', '?', '*', '\\', '(', '[', '+', '$', '中', ':'];
const randStr = (n) => Array.from({ length: n }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
const patterns = [...crafted, ...Array.from({ length: 400 }, () => randStr(1 + Math.floor(Math.random() * 10)))];
const urls = [
    ...crafted,
    'https://studio.youtube.com/youtubei/v1/upload/createvideo?alt=json&x=1',
    'https://www.youtube.com/youtubei/v1/log_event',
    'https://a.com/p?q=1',
    'https://a.com/pXq=1',
    'https://a.com/*',
    'https://a.com/x',
    'a\\',
    ...Array.from({ length: 300 }, () => randStr(Math.floor(Math.random() * 12))),
];
let pairs = 0;
let diff = 0;
for (const p of patterns) {
    const a = oldGlobToRegExp(p);
    const b = globToRegExp(p);
    if (a.source !== b.source || a.flags !== b.flags) {
        diff += 1;
        console.log(`    编译结果不同:${JSON.stringify(p)}`);
        continue;
    }
    for (const u of urls) {
        pairs += 1;
        if (a.test(u) !== b.test(u)) {
            diff += 1;
            console.log(`    匹配不同:${JSON.stringify(p)} vs ${JSON.stringify(u)}`);
        }
    }
}
assert(diff === 0, `${patterns.length} 种写法 × ${urls.length} 个网址 = ${pairs} 组,编译结果与匹配结果全部一致`);

// ---------- 缓存生效 ----------
console.log('\n② 缓存确实生效');
const p = 'https://studio.youtube.com/*';
assert(globToRegExp(p) === globToRegExp(p), '同一写法两次取到的是同一个对象(只编译了一次)');
assert(globToRegExp(p) !== globToRegExp(p + 'x'), '不同写法各自编译,互不串用');
const re = globToRegExp(p);
const seq = ['https://studio.youtube.com/a', 'https://x.com/', 'https://studio.youtube.com/b', 'https://studio.youtube.com/a'];
const r1 = seq.map((u) => re.test(u));
const r2 = seq.map((u) => globToRegExp(p).test(u));
assert(
    JSON.stringify(r1) === '[true,false,true,true]' && JSON.stringify(r1) === JSON.stringify(r2) && re.lastIndex === 0,
    '共用同一对象反复匹配,结果稳定、不留上次的状态'
);

// ---------- 上层匹配函数 ----------
console.log('\n③ 上层匹配函数结果不变');
const rules = [
    { urlPattern: '*log_event*', id: 1 },
    { urlPattern: 'https://studio.youtube.com/youtubei/v1/upload/createvideo?alt=json', id: 2 },
    { urlPattern: '*', id: 3 },
];
const u1 = 'https://www.youtube.com/youtubei/v1/log_event?alt=json';
const u2 = 'https://studio.youtube.com/youtubei/v1/upload/createvideo?alt=json';
assert(matchRule(rules, u1)?.id === 1 && matchRule(rules, u1)?.id === 1, 'matchRule 连续两次都命中第 1 条');
assert(matchRule(rules.slice(1), u2)?.id === 2, 'matchRule 精确网址命中');
assert(matchRule([{ urlPattern: 'https://x.com/' }], u1) === null, 'matchRule 不匹配返回 null');
const blocks = [
    { urlPattern: u2, method: 'GET', mode: 'hold' },
    { urlPattern: u2, method: 'POST', mode: 'hold', id: 'b2' },
];
assert(matchBlockRule(blocks, u2, 'POST', {}, null)?.id === 'b2', 'matchBlockRule 先比网址再比方法,结果不变');

// ---------- 提速 ----------
console.log('\n④ 提速实测');
const real = [
    'https://studio.youtube.com/youtubei/v1/upload/createvideo?alt=json',
    'https://studio.youtube.com/youtubei/v1/video_manager/*',
    '*youtubei/v1/upload/feedback*',
    'https://upload.youtube.com/upload/studio*',
    '*youtubei/v1/creator/get_creator_videos*',
    '*youtubei/v1/att/esr*',
    '*youtubei/v1/updated_metadata*',
    'https://studio.youtube.com/youtubei/v1/creator/enqueue_post_video_processing_action*',
    '*youtubei/v1/log_event*',
];
const N = 20000;
const url = 'https://www.youtube.com/youtubei/v1/log_event?alt=json&key=abcdefg';
let t = process.hrtime.bigint();
for (let i = 0; i < N; i++) for (const q of real) oldGlobToRegExp(q).test(url);
const before = Number(process.hrtime.bigint() - t) / 1e6;
t = process.hrtime.bigint();
for (let i = 0; i < N; i++) for (const q of real) globToRegExp(q).test(url);
const after = Number(process.hrtime.bigint() - t) / 1e6;
console.log(`    ${N} 个请求 × ${real.length} 条规则:修改前 ${before.toFixed(0)} 毫秒,修改后 ${after.toFixed(0)} 毫秒`);
assert(after * 3 < before, `修改后至少快 3 倍(实际约 ${(before / Math.max(after, 0.001)).toFixed(0)} 倍)`);

if (failed > 0) {
    console.log(`\n❌ 未通过 ${failed} 项`);
    process.exit(1);
}
console.log('\n✅ 全部通过');
process.exit(0);
