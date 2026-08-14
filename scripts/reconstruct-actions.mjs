// 从时间线 + dumps 反推用户在页面上做了什么操作
import fs from 'node:fs';
import path from 'node:path';

const tlDir = 'timelines', dDir = 'dumps';
const tlFile = path.join(tlDir, fs.readdirSync(tlDir).filter((f) => f.endsWith('.jsonl')).sort().pop());
const tl = fs.readFileSync(tlFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const idxFile = path.join(dDir, fs.readdirSync(dDir).filter((f) => f.startsWith('rec-index-')).sort().pop());
const idx = fs.readFileSync(idxFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const fileOf = new Map();
for (const r of idx) fileOf.set(r.networkId + ':' + r.kind, r.file);
const J = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dDir, f), 'utf8')); } catch { return null; } };

const reqs = tl.filter((r) => r.kind === 'request').sort((a, b) => new Date(a.t) - new Date(b.t));
const resOf = new Map(tl.filter((r) => r.kind === 'response').map((r) => [r.id, r]));
const t0 = new Date(reqs[0].t).getTime();
const at = (r) => '+' + ((new Date(r.t) - t0) / 1000).toFixed(1).padStart(5) + 's';
const ep = (u) => { try { const x = new URL(u); return x.host.replace('studio.youtube.com', 'S') + x.pathname.replace('/youtubei/v1/', '/'); } catch { return u.slice(0, 60); } };

console.log('════ A. Referer 演进(= 用户所在页面路径) ════');
let prevRef = null;
for (const r of reqs) {
    const ref = r.reqHeaders?.Referer || r.reqHeaders?.referer;
    if (ref && ref !== prevRef) { console.log(at(r), ref, '   ← 触发请求:', ep(r.url)); prevRef = ref; }
}

console.log('\n════ B. clientScreenNonce 演进(= Studio 内部"屏幕"切换) ════');
const seenNonce = new Map();
for (const r of reqs) {
    const f = fileOf.get(r.id + ':request');
    if (!f) continue;
    const b = J(f);
    const n = b?.context?.clickTracking?.clientScreenNonce;
    if (n && !seenNonce.has(n)) { seenNonce.set(n, r); console.log(at(r), n, ' 首次出现于', ep(r.url)); }
}

console.log('\n════ C. clickTracking veType(= 用户点击的 UI 元素类型) ════');
const ve = new Map();
for (const r of reqs) {
    const f = fileOf.get(r.id + ':request');
    if (!f) continue;
    const b = J(f);
    const v = b?.context?.clickTracking?.visualElement?.veType;
    if (v == null) continue;
    if (!ve.has(v)) ve.set(v, []);
    ve.get(v).push({ t: at(r), ep: ep(r.url) });
}
for (const [v, list] of [...ve.entries()].sort((a, b) => a[1][0].t.localeCompare(b[1][0].t)))
    console.log(`veType=${String(v).padEnd(7)} ×${String(list.length).padStart(2)}  首次 ${list[0].t}  ${[...new Set(list.map((x) => x.ep))].join(', ').slice(0, 100)}`);

console.log('\n════ D. 非 feedback 请求全序列(feedback 折叠) ════');
let fbRun = 0;
for (const r of reqs) {
    if (/upload\/feedback/.test(r.url)) { fbRun++; continue; }
    if (fbRun) { console.log(`        … feedback 轮询 ×${fbRun}`); fbRun = 0; }
    const res = resOf.get(r.id);
    let note = '';
    const f = fileOf.get(r.id + ':request');
    if (f) {
        const b = J(f);
        if (b) {
            const bits = [];
            for (const k of ['encryptedVideoId', 'videoId', 'sourceVideoId', 'pageSize', 'filter', 'order', 'mask', 'query', 'playlistId', 'flowType']) {
                if (b[k] !== undefined) bits.push(`${k}=${JSON.stringify(b[k]).slice(0, 90)}`);
            }
            if (b.privacyState) bits.push('privacyState=' + JSON.stringify(b.privacyState));
            if (b.madeForKids) bits.push('madeForKids=' + JSON.stringify(b.madeForKids).slice(0, 70));
            if (b.draftState) bits.push('draftState=' + JSON.stringify(b.draftState).slice(0, 70));
            if (b.title) bits.push('title=' + JSON.stringify(b.title).slice(0, 70));
            note = bits.join('  ');
        }
    }
    console.log(at(r), String(res?.status ?? '-').padStart(3), r.method.padEnd(4), ep(r.url).padEnd(44), note.slice(0, 170));
}
if (fbRun) console.log(`        … feedback 轮询 ×${fbRun}`);

console.log('\n════ E. get_creator_videos / list_creator_videos 请求参数(看列表在查什么) ════');
for (const r of reqs.filter((x) => /creator\/(get|list)_creator_videos/.test(x.url))) {
    const f = fileOf.get(r.id + ':request');
    if (!f) continue;
    const b = J(f); if (!b) continue;
    const keep = Object.fromEntries(Object.entries(b).filter(([k]) => !['context', 'mask'].includes(k)));
    console.log(at(r), ep(r.url), JSON.stringify(keep).slice(0, 260));
}

console.log('\n════ F. log_event / play.google.com log 内容(UI 埋点) ════');
for (const r of reqs.filter((x) => /log_event|play\.google\.com\/log/.test(x.url))) {
    const f = fileOf.get(r.id + ':request');
    const body = f ? fs.readFileSync(path.join(dDir, f), 'utf8') : (r.reqBody || '');
    console.log(at(r), ep(r.url), 'len=' + body.length);
    console.log('   ', body.slice(0, 700).replace(/\s+/g, ' '));
}

console.log('\n════ G. 视频 ID 首次/末次出现时刻 ════');
const idHits = new Map();
for (const r of reqs) {
    const txt = (r.reqBody || '') + ' ' + r.url;
    for (const m of txt.matchAll(/([\w-]{11})/g)) {
        const id = m[1];
        if (!/^(86tWkG1GoEQ|jq6KD5DxhZA|teqCYHnGuY4)$/.test(id)) continue;
        if (!idHits.has(id)) idHits.set(id, []);
        idHits.get(id).push({ t: at(r), ep: ep(r.url) });
    }
}
for (const [id, list] of idHits)
    console.log(id, `×${list.length}`, '首', list[0].t, list[0].ep, '| 末', list[list.length - 1].t, list[list.length - 1].ep);
