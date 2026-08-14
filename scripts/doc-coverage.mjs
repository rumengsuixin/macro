// 核查文档相对原始数据的信息覆盖率：哪些接口细节在文档里、哪些被截断、哪些完全没写
import fs from 'node:fs';
import path from 'node:path';

const doc = fs.readFileSync('YouTube剪辑另存为新视频流程分析.html', 'utf8');
const idx = fs.readFileSync('dumps/rec-index-20260814-100531351.jsonl', 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const tl = fs.readFileSync('timelines/timeline-replay-20260814-100531351.jsonl', 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const J = (f) => { try { return JSON.parse(fs.readFileSync(path.join('dumps', f), 'utf8')); } catch { return null; } };

console.log('════ 1. 文档里的截断标记 ════');
console.log('省略号 "…" 出现次数:', (doc.match(/…/g) || []).length);
console.log('"共N字符" 标注:', (doc.match(/共\d+字符/g) || []).join(', ') || '(无)');

console.log('\n════ 2. 每个端点：请求体字段是否在文档中出现 ════');
const eps = new Map();
for (const r of idx.filter((x) => x.kind === 'request')) {
    const p = new URL(r.url).pathname.replace('/youtubei/v1/', '');
    if (!eps.has(p)) eps.set(p, r);
}
const rows = [];
for (const [p, r] of eps) {
    const b = J(r.file) || {};
    const keys = Object.keys(b).filter((k) => k !== 'context');
    const inDoc = keys.filter((k) => doc.includes(k));
    const epInDoc = doc.includes(p.split('/').pop());
    rows.push({ 端点: p, 请求体字段数: keys.length, 文档提及字段: inDoc.length, 端点被提及: epInDoc ? '是' : '否', 缺失字段: keys.filter((k) => !doc.includes(k)).join(',') || '-' });
}
console.table(rows);

console.log('\n════ 3. 响应体顶层键覆盖 ════');
const resRows = [];
const seen = new Set();
for (const r of idx.filter((x) => x.kind === 'response')) {
    const p = new URL(r.url).pathname.replace('/youtubei/v1/', '');
    if (seen.has(p)) continue;
    seen.add(p);
    const b = J(r.file) || {};
    const keys = Object.keys(b);
    resRows.push({ 端点: p, 响应顶层键: keys.join(','), 文档覆盖: keys.filter((k) => doc.includes(k)).length + '/' + keys.length });
}
console.table(resRows);

console.log('\n════ 4. 关键长字段：文档给了全文还是截断 ════');
const checks = [
    ['videoReadMask', 'metadata_update', 'request'],
    ['attestationResponseData', 'metadata_update', 'request'],
    ['mask (get_creator_videos)', 'get_creator_videos', 'request'],
    ['eats', 'edit_video_as_new', 'request'],
];
for (const [label, ep, kind] of checks) {
    const r = idx.find((x) => x.url.includes(ep) && x.kind === kind);
    if (!r) continue;
    const b = J(r.file) || {};
    const key = label.split(' ')[0];
    let val = b[key] ?? b.context?.request?.[key];
    if (val === undefined && key === 'mask') val = b.mask;
    if (val === undefined) continue;
    const s = typeof val === 'string' ? val : JSON.stringify(val);
    // 取该值的中段 60 字符，看文档里有没有
    const midChunk = s.slice(Math.floor(s.length / 2), Math.floor(s.length / 2) + 50);
    console.log(`${label.padEnd(28)} 长度 ${String(s.length).padStart(5)} | 文档含中段样本: ${doc.includes(midChunk) ? '是(全文)' : '否(已截断)'}`);
}

console.log('\n════ 5. 请求头覆盖 ════');
const editReq = tl.find((r) => r.kind === 'request' && /edit_video_as_new/.test(r.url));
const hdrs = Object.keys(editReq.reqHeaders);
console.log('主链路请求头共', hdrs.length, '个');
console.log('文档未提及的:', hdrs.filter((h) => !doc.includes(h)).join(', ') || '(全部提及)');
const mu = tl.find((r) => r.kind === 'request' && /metadata_update/.test(r.url));
console.log('metadata_update 请求头共', Object.keys(mu.reqHeaders).length, '个 | 文档是否单列该端点请求头:', doc.includes('metadata_update') && doc.includes('SAPISIDHASH') ? '共用主链路说明' : '否');

console.log('\n════ 6. 文档未展开的响应体（按体积排序 TOP 10）════');
const big = idx.filter((x) => x.kind === 'response').map((r) => ({
    ep: new URL(r.url).pathname.replace('/youtubei/v1/', ''),
    size: fs.statSync(path.join('dumps', r.file)).size, file: r.file,
})).sort((a, b) => b.size - a.size).slice(0, 10);
for (const x of big) console.log(String((x.size / 1024).toFixed(1)).padStart(7) + ' KB', x.ep);

console.log('\n════ 7. 结论量化 ════');
const totalEp = eps.size;
const mentioned = rows.filter((r) => r.端点被提及 === '是').length;
const fullFields = rows.filter((r) => r.缺失字段 === '-').length;
console.log(`落盘端点 ${totalEp} 个 | 文档提及 ${mentioned} 个 | 请求体字段全覆盖 ${fullFields} 个`);
