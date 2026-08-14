// 分析 timelines/*.jsonl 与 dumps/rec-index-*.jsonl 的对应关系
// 用法: node scripts/analyze-timeline.mjs [时间线文件] [索引文件]
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.cwd());
const tlDir = path.join(root, 'timelines');
const dumpDir = path.join(root, 'dumps');

function pickLatest(dir, prefix, suffix) {
    const list = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(suffix));
    list.sort();
    return list.length ? path.join(dir, list[list.length - 1]) : null;
}

const tlFile = process.argv[2] || pickLatest(tlDir, 'timeline-', '.jsonl');
const idxFile = process.argv[3] || pickLatest(dumpDir, 'rec-index-', '.jsonl');

function readJsonl(file) {
    const out = [];
    let bad = 0;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
            out.push(JSON.parse(line));
        } catch {
            bad += 1;
        }
    }
    return { rows: out, bad };
}

const { rows: tl, bad: tlBad } = readJsonl(tlFile);
const { rows: idx, bad: idxBad } = readJsonl(idxFile);

console.log('════ 文件 ════');
console.log('时间线:', path.basename(tlFile), `${(fs.statSync(tlFile).size / 1024).toFixed(0)} KB`, `${tl.length} 条 (坏行 ${tlBad})`);
console.log('索引  :', path.basename(idxFile), `${(fs.statSync(idxFile).size / 1024).toFixed(0)} KB`, `${idx.length} 条 (坏行 ${idxBad})`);

// ── 时间线概况 ──
const byKind = {};
for (const r of tl) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
console.log('\n════ 时间线 kind 分布 ════');
console.table(byKind);

const t0 = new Date(tl[0].t).getTime();
const tN = Math.max(...tl.map((r) => new Date(r.t).getTime()));
console.log('时间跨度:', tl[0].t, '→', new Date(tN).toISOString(), `(${((tN - t0) / 1000).toFixed(1)}s)`);

// session 分布 (id = `${sid}#${networkId}`)
const bySession = {};
for (const r of tl) {
    const sid = String(r.id || '').split('#')[0];
    bySession[sid] = (bySession[sid] || 0) + 1;
}
console.log('\nCDP session 分布 (sid → 条数):', bySession);

// 请求配对
const tlReq = new Map();
const tlRes = new Map();
const tlFail = new Map();
for (const r of tl) {
    if (r.kind === 'request') tlReq.set(r.id, r);
    else if (r.kind === 'response') tlRes.set(r.id, r);
    else if (r.kind === 'loadingFailed' || r.kind === 'failed') tlFail.set(r.id, r);
}
const noRes = [...tlReq.keys()].filter((k) => !tlRes.has(k) && !tlFail.has(k));
const orphanRes = [...tlRes.keys()].filter((k) => !tlReq.has(k));
console.log(`\n请求 ${tlReq.size} 个 | 有响应 ${tlRes.size} | 失败 ${tlFail.size} | 无响应无失败(悬空) ${noRes.length} | 孤儿响应 ${orphanRes.length}`);
if (tlFail.size) {
    console.log('失败明细:');
    for (const r of tlFail.values()) console.log('  ', r.errorText || r.error || '-', r.url?.slice(0, 110));
}
if (noRes.length) {
    console.log('悬空请求(前 10):');
    for (const k of noRes.slice(0, 10)) console.log('  ', tlReq.get(k).method, tlReq.get(k).url.slice(0, 110));
}

// 域名 / 路径 TOP
function host(u) {
    try {
        return new URL(u).host;
    } catch {
        return '?';
    }
}
function endpoint(u) {
    try {
        const x = new URL(u);
        return x.host + x.pathname;
    } catch {
        return u.slice(0, 80);
    }
}
function top(arr, n = 15) {
    const m = {};
    for (const v of arr) m[v] = (m[v] || 0) + 1;
    return Object.entries(m)
        .sort((a, b) => b[1] - a[1])
        .slice(0, n);
}
const reqs = [...tlReq.values()];
console.log('\n════ 域名 TOP ════');
for (const [k, v] of top(reqs.map((r) => host(r.url)))) console.log(String(v).padStart(4), k);
console.log('\n════ 端点 TOP 15 ════');
for (const [k, v] of top(reqs.map((r) => endpoint(r.url)), 15)) console.log(String(v).padStart(4), k);
console.log('\n方法分布:', Object.fromEntries(top(reqs.map((r) => r.method))));

// 状态码
console.log('状态码分布:', Object.fromEntries(top([...tlRes.values()].map((r) => String(r.status)))));

// reqBody 覆盖率（record.includeBody）
const withBody = reqs.filter((r) => typeof r.reqBody === 'string' && r.reqBody.length);
const posts = reqs.filter((r) => r.method !== 'GET');
console.log(`\nreqBody 内联: ${withBody.length}/${posts.length} 个非 GET 请求带体`);

// ── 索引概况 ──
console.log('\n════ dumps 索引 ════');
const idxReq = idx.filter((r) => r.kind === 'request');
const idxRes = idx.filter((r) => r.kind === 'response');
console.log(`request ${idxReq.length} | response ${idxRes.length}`);
const idxByNet = new Map();
for (const r of idx) {
    if (!idxByNet.has(r.networkId)) idxByNet.set(r.networkId, []);
    idxByNet.get(r.networkId).push(r);
}
console.log('去重后 networkId 数:', idxByNet.size);
const dupNet = [...idxByNet.entries()].filter(([, v]) => v.filter((x) => x.kind === 'request').length > 1);
console.log('同一 networkId 被记多次 request 的:', dupNet.length, dupNet.slice(0, 5).map(([k, v]) => `${k}×${v.length}`).join(' '));

console.log('\n落盘端点 TOP:');
for (const [k, v] of top(idxReq.map((r) => endpoint(r.url)), 20)) console.log(String(v).padStart(4), k);

console.log('\n落盘响应状态码:', Object.fromEntries(top(idxRes.map((r) => String(r.status)))));
console.log('落盘响应 mimeType:', Object.fromEntries(top(idxRes.map((r) => r.mimeType || '-'))));

// 耗时 TOP
const slow = idxRes.filter((r) => typeof r.timingMs === 'number').sort((a, b) => b.timingMs - a.timingMs).slice(0, 10);
console.log('\n最慢 10 个落盘请求:');
for (const r of slow) console.log(String(r.timingMs).padStart(7) + 'ms', String(r.status).padStart(3), endpoint(r.url));

// ── join：索引 networkId ↔ 时间线 id ──
console.log('\n════ join 校验 (索引 networkId ↔ 时间线 id) ════');
const tlIds = new Set(tl.map((r) => r.id));
const hit = [...idxByNet.keys()].filter((k) => tlIds.has(k));
const miss = [...idxByNet.keys()].filter((k) => !tlIds.has(k));
console.log(`索引 networkId 命中时间线: ${hit.length}/${idxByNet.size}`);
if (miss.length) console.log('未命中(前 10):', miss.slice(0, 10));

// 反向：时间线里命中 saveBodies urlPattern 的请求，是否都有落盘
const savePat = /^https:\/\/studio\.youtube\.com\/youtubei\/v1\//;
const shouldSave = reqs.filter((r) => savePat.test(r.url));
const savedNet = new Set(idxReq.map((r) => r.networkId));
const missedSave = shouldSave.filter((r) => !savedNet.has(r.id));
console.log(`\n时间线中匹配 saveBodies 规则(studio.youtube.com/youtubei/v1/*)的请求: ${shouldSave.length}`);
console.log(`其中已落盘: ${shouldSave.length - missedSave.length} | 未落盘: ${missedSave.length}`);
if (missedSave.length) {
    console.log('未落盘明细(前 15):');
    for (const r of missedSave.slice(0, 15)) console.log('  ', r.method, endpoint(r.url), tlRes.get(r.id)?.status ?? (tlFail.has(r.id) ? 'FAILED' : 'no-res'));
}
// 落盘了但不在时间线匹配集里的
const extra = idxReq.filter((r) => !savePat.test(r.url));
console.log(`落盘但不匹配该 pattern 的 request: ${extra.length}`, extra.slice(0, 5).map((r) => endpoint(r.url)));

// ── 落盘文件完整性 ──
console.log('\n════ dumps 文件完整性 ════');
const onDisk = new Set(fs.readdirSync(dumpDir));
const missingFile = idx.filter((r) => !onDisk.has(r.file));
console.log(`索引引用文件 ${idx.length} 个, 缺失 ${missingFile.length}`);
if (missingFile.length) console.log('缺失(前 10):', missingFile.slice(0, 10).map((r) => r.file));
const referenced = new Set(idx.map((r) => r.file));
const orphanFile = [...onDisk].filter((f) => f.startsWith('rec-') && !f.includes('index') && !referenced.has(f));
console.log(`磁盘上无索引引用的孤儿 dump 文件: ${orphanFile.length}`, orphanFile.slice(0, 5));

let totalBytes = 0;
for (const f of referenced) if (onDisk.has(f)) totalBytes += fs.statSync(path.join(dumpDir, f)).size;
console.log(`落盘体总大小: ${(totalBytes / 1024).toFixed(0)} KB`);

// 最大的几个响应体
const sizes = idxRes
    .filter((r) => onDisk.has(r.file))
    .map((r) => ({ size: fs.statSync(path.join(dumpDir, r.file)).size, ep: endpoint(r.url), file: r.file }))
    .sort((a, b) => b.size - a.size)
    .slice(0, 8);
console.log('\n最大 8 个响应体:');
for (const s of sizes) console.log(String((s.size / 1024).toFixed(1)).padStart(8) + ' KB', s.ep);

// 空/异常响应体
const tiny = idxRes.filter((r) => onDisk.has(r.file) && fs.statSync(path.join(dumpDir, r.file)).size < 64);
console.log(`\n疑似空响应体(<64B): ${tiny.length}`);
for (const r of tiny.slice(0, 10)) {
    const body = fs.readFileSync(path.join(dumpDir, r.file), 'utf8');
    console.log('  ', String(r.status), endpoint(r.url), '→', JSON.stringify(body.slice(0, 60)));
}

// ── 业务视角：youtubei 各接口调用序列 ──
console.log('\n════ youtubei 关键接口时序 ════');
const key = reqs
    .filter((r) => /youtubei\/v1\/(upload|video_editor|creator|video_manager)/.test(r.url) || /upload\.youtube\.com/.test(r.url))
    .sort((a, b) => new Date(a.t) - new Date(b.t));
for (const r of key.slice(0, 60)) {
    const res = tlRes.get(r.id);
    const dt = ((new Date(r.t) - t0) / 1000).toFixed(1).padStart(6);
    const mark = r.reqHeaders?.['x-macro'] || r.reqHeaders?.['X-Macro'] || '';
    const resend = r.reqHeaders?.['x-macro-resend'] || '';
    console.log(
        `+${dt}s ${String(res?.status ?? (tlFail.has(r.id) ? 'ERR' : '...')).padStart(3)} ${r.method.padEnd(4)} ${endpoint(r.url).replace('studio.youtube.com/youtubei/v1/', '…/')}` +
            (mark ? `  [x-macro=${mark}]` : '') +
            (resend ? `  [resend hop=${resend}]` : '')
    );
}
console.log(`(共 ${key.length} 条关键接口)`);
