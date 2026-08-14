// 深挖 dumps 里的请求/响应体业务内容
import fs from 'node:fs';
import path from 'node:path';

const dumpDir = path.resolve('dumps');
const idxFile = path.join(dumpDir, fs.readdirSync(dumpDir).filter((f) => f.startsWith('rec-index-')).sort().pop());
const idx = fs.readFileSync(idxFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));

const read = (f) => {
    try {
        return fs.readFileSync(path.join(dumpDir, f), 'utf8');
    } catch {
        return '';
    }
};
const readJson = (f) => {
    try {
        return JSON.parse(read(f));
    } catch {
        return null;
    }
};
const ep = (u) => {
    try {
        const x = new URL(u);
        return x.pathname.replace('/youtubei/v1/', '');
    } catch {
        return u;
    }
};
const byNet = new Map();
for (const r of idx) {
    if (!byNet.has(r.networkId)) byNet.set(r.networkId, {});
    byNet.get(r.networkId)[r.kind] = r;
}
const pairs = [...byNet.values()].sort((a, b) => new Date(a.request?.t || 0) - new Date(b.request?.t || 0));
const t0 = new Date(pairs[0].request.t).getTime();
const at = (r) => '+' + ((new Date(r.t) - t0) / 1000).toFixed(1) + 's';

console.log('════ 1. edit_video_as_new (剪辑另存为新视频) ════');
for (const p of pairs.filter((p) => /edit_video_as_new/.test(p.request?.url || ''))) {
    const req = readJson(p.request.file);
    const res = readJson(p.response?.file);
    console.log(at(p.request), '请求关键字段:');
    console.log('  sourceVideoId    :', req?.sourceVideoId);
    console.log('  frontendUploadId :', req?.frontendUploadId);
    console.log('  videoEdit        :', JSON.stringify(req?.videoEdit));
    console.log('  videoMetadata    :', JSON.stringify(req?.videoMetadata));
    console.log('  响应顶层键        :', res ? Object.keys(res).join(', ') : '(解析失败)');
    console.log('  响应摘要         :', JSON.stringify(res).slice(0, 900));
}

console.log('\n════ 2. upload/feedback 轮询演进 ════');
const fb = pairs.filter((p) => /upload\/feedback/.test(p.request?.url || ''));
console.log(`共 ${fb.length} 次, 间隔约 ${((new Date(fb[fb.length - 1].request.t) - new Date(fb[0].request.t)) / 1000 / (fb.length - 1)).toFixed(1)}s`);
const firstReq = readJson(fb[0].request.file);
console.log('请求体键:', firstReq ? Object.keys(firstReq).join(', ') : '?');
console.log('请求体(去 context):', JSON.stringify(Object.fromEntries(Object.entries(firstReq || {}).filter(([k]) => k !== 'context'))).slice(0, 600));

// 从响应里抽进度文本 / 状态
function digProgress(obj, out = []) {
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string') {
            if (/%|处理|上传|Process|SCHEDULED|EDIT|已完成|完成/.test(v) && v.length < 120) out.push(`${k}=${v}`);
        } else if (typeof v === 'number' && /progress|percent|Progress|Percent/.test(k)) {
            out.push(`${k}=${v}`);
        } else digProgress(v, out);
    }
    return out;
}
let prev = '';
for (let i = 0; i < fb.length; i++) {
    const p = fb[i];
    const res = readJson(p.response?.file);
    const sig = [...new Set(digProgress(res))].join(' | ');
    if (sig !== prev || i === 0 || i === fb.length - 1) {
        console.log(at(p.request), (sig || '(无进度字段)').slice(0, 200));
        prev = sig;
    }
}

console.log('\n════ 3. metadata_update ════');
for (const p of pairs.filter((p) => /metadata_update/.test(p.request?.url || ''))) {
    const req = readJson(p.request.file);
    const res = readJson(p.response?.file);
    const keys = req ? Object.keys(req).filter((k) => k !== 'context') : [];
    console.log(at(p.request), '请求字段:', keys.join(', '));
    for (const k of keys) {
        const v = JSON.stringify(req[k]);
        console.log('   ', k, '=', v.length > 200 ? v.slice(0, 200) + '…' : v);
    }
    console.log('    响应键:', res ? Object.keys(res).join(', ') : '?', '| 大小', (read(p.response.file).length / 1024).toFixed(1) + 'KB');
}

console.log('\n════ 4. 各端点请求体大小 / 是否含视频 ID ════');
const groups = new Map();
for (const p of pairs) {
    const name = ep(p.request.url);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(p);
}
for (const [name, list] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const reqSz = list.map((p) => read(p.request.file).length);
    const resSz = list.map((p) => (p.response ? read(p.response.file).length : 0));
    const avg = (a) => (a.reduce((x, y) => x + y, 0) / a.length / 1024).toFixed(1);
    console.log(
        String(list.length).padStart(3),
        '×',
        name.padEnd(42),
        `req均 ${avg(reqSz)}KB  res均 ${avg(resSz)}KB`
    );
}

console.log('\n════ 5. 视频 ID 出现足迹 ════');
const ids = new Map();
for (const p of pairs) {
    for (const kind of ['request', 'response']) {
        const r = p[kind];
        if (!r) continue;
        const txt = read(r.file);
        for (const m of txt.matchAll(/"(?:videoId|sourceVideoId|encryptedVideoId|externalVideoId)":"([\w-]{11})"/g)) {
            const id = m[1];
            if (!ids.has(id)) ids.set(id, new Set());
            ids.get(id).add(ep(r.url));
        }
    }
}
for (const [id, eps] of [...ids.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 12)) {
    console.log(id, '→', [...eps].join(', ').slice(0, 130));
}

console.log('\n════ 6. 时间线 vs dumps 的体覆盖差异 ════');
const tlDir = path.resolve('timelines');
const tlFile = path.join(tlDir, fs.readdirSync(tlDir).filter((f) => f.endsWith('.jsonl')).sort().pop());
const tl = fs.readFileSync(tlFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const tlReq = tl.filter((r) => r.kind === 'request');
const tlRes = tl.filter((r) => r.kind === 'response');
console.log('时间线 request 带 reqBody:', tlReq.filter((r) => r.reqBody).length, '/', tlReq.length);
console.log('时间线 response 带 resBody:', tlRes.filter((r) => r.resBody || r.body).length, '/', tlRes.length);
console.log('→ 响应体只能从 dumps 拿, 时间线只有元数据 + 请求体');
const noDump = tlReq.filter((r) => !byNet.has(r.id));
console.log('\n时间线有、dumps 无(不匹配 saveBodies 规则)的请求:');
const m = {};
for (const r of noDump) {
    const k = (() => {
        try {
            const u = new URL(r.url);
            return u.host + u.pathname;
        } catch {
            return r.url;
        }
    })();
    m[k] = (m[k] || 0) + 1;
}
for (const [k, v] of Object.entries(m).sort((a, b) => b[1] - a[1])) console.log(String(v).padStart(3), k);
