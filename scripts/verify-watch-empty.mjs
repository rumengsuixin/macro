// 旁路监听「空采集告警 + 行键」端到端自检。
//
// 治的是一类**静默失败**:采集规则没命中时,面板上写的是「采集完成(0 行,无变化)」——
// 与一切正常的轮次一字不差,于是监听可以整夜跑在一条早就失效的规则上,而用户以为「一直没变化」。
// (真踩过:规则还是别的站留下的模板。)
//
// 断言:
//   ① list 模式采不到行时,每轮 snapshot 带 empty=true,状态里 consecutiveEmpty 逐轮累加
//   ② 连续到阈值才告警(第一轮不报 —— 0 行**可能是合法的**),且**只报一次**不刷屏
//   ③ 页面恢复有数据后:告警复位、consecutiveEmpty 归零、empty=false,且不误报
//   ④ single 模式「采到行但字段全空」也算空 —— 它恒返回一行,只看行数永远发现不了问题
//   ⑤ 行键(rowKey)贯通到运行时:配了它,同一行改值被认成「改值」而不是「删一行 + 加一行」
//
// ⚠️ 本脚本偏慢(约 1.5 分钟),不是写得笨:list 模式一行都没匹配上时,extractor 的
//    waitListReady 会按 PAGE_SETTLE_TIMEOUT **空等 30 秒**才收工 —— 也就是说「规则没命中」
//    的那种轮次,每轮真实开销就是 30 秒。测试只能按真实开销给等待时间。
// 用法:npm run build && node scripts/verify-watch-empty.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassiveWatcher } from '../dist/core/passive-watcher.js';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 39993;
const CDP_PORT = 39994;

/** 目标页是否有数据:false 时页面结构还在(容器在),但一行都没有 */
let hasRows = false;
/** 金额,用于制造「同一行改值」 */
let amount = 100;
const server = http.createServer((req, res) => {
    if (req.url.startsWith('/rows=')) {
        hasRows = req.url.endsWith('1');
        res.writeHead(200).end('ok');
        return;
    }
    if (req.url.startsWith('/bump')) {
        amount += 55;
        res.writeHead(200).end('ok');
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url.startsWith('/watch')) {
        const rows = hasRows
            ? '<div class="row"><span class="no">T1</span><span class="amt">' +
              amount +
              '</span></div>' +
              '<div class="row"><span class="no">T2</span><span class="amt">200</span></div>'
            : '';
        res.end(
            '<!doctype html><meta charset="utf-8"><title>被监听页</title>' +
                '<h1>订单</h1><div id="list">' +
                rows +
                '</div>'
        );
        return;
    }
    res.end('<!doctype html><meta charset="utf-8"><title>用户页</title><div id="mark">用户自己的内容</div>');
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + PORT;

const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-we-'));
const proc = spawn(
    CHROME,
    [
        '--remote-debugging-port=' + CDP_PORT,
        '--user-data-dir=' + udd,
        '--no-first-run',
        '--no-default-browser-check',
        BASE + '/user',
    ],
    { stdio: 'ignore' }
);
let ver = null;
for (let i = 0; i < 60; i++) {
    try {
        ver = await (await fetch('http://127.0.0.1:' + CDP_PORT + '/json/version')).json();
        break;
    } catch {
        await new Promise((r) => setTimeout(r, 500));
    }
}
if (!ver) {
    console.error('Chrome 没起来');
    process.exit(1);
}
console.log('[环境] ' + ver.Browser + '(冒充「用户正在用的外部浏览器」)\n');

let failed = 0;
let passed = 0;
const check = (ok, label, extra) => {
    console.log(`  ${ok ? '✔' : '✘'} ${label}${extra ? ' —— ' + extra : ''}`);
    ok ? passed++ : failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EXTERNAL = { provider: 'manual', endpoint: 'http://127.0.0.1:' + CDP_PORT, closeOnFinish: false };
const LIST_EXTRACT = {
    mode: 'list',
    listSelector: '#list .row',
    fields: [
        { name: '订单号', selector: '.no', type: 'text' },
        { name: '金额', selector: '.amt', type: 'text' },
    ],
};

// ══ 一、一行都没采到:逐轮累加、到阈值才报、只报一次 ═══════════════════
console.log('【一】采不到东西时,不能和正常轮次长得一样(每轮空等 30 秒,请稍候)');
hasRows = false;
const snaps = [];
const errors = [];
const w1 = new PassiveWatcher({
    external: EXTERNAL,
    url: BASE + '/watch',
    extract: LIST_EXTRACT,
    intervalMs: 1000,
    refresh: 'reload',
    emptyAlertRounds: 2,
    onSnapshot: (info) => snaps.push(info),
    onError: (m) => errors.push(m),
});
await w1.start();
await sleep(70000); // 2 轮 × (30 秒空等 + 1 秒间隔) + 余量

check(snaps.length >= 2, '① 跑够了轮次', snaps.length + ' 轮');
check(
    snaps.length > 0 && snaps.every((s) => s.empty),
    '① 采不到东西的每一轮都标了 empty',
    snaps.filter((s) => s.empty).length + '/' + snaps.length
);
check(w1.getStatus().consecutiveEmpty >= 2, '① consecutiveEmpty 逐轮累加', String(w1.getStatus().consecutiveEmpty));
const emptyErrs = errors.filter((m) => m.includes('什么也没采到'));
check(emptyErrs.length === 1, '② 到阈值报了,且只报一次(不每轮刷屏)', emptyErrs.length + ' 次');
check(
    (emptyErrs[0] || '').includes('采集规则没命中'),
    '② 告警直指最可能的原因,而不是干巴巴一句「没数据」',
    (emptyErrs[0] || '').slice(0, 34)
);
check(
    snaps.length > 0 && !snaps[0].changed,
    '② 空轮次之间不算「变化」(空 → 空,指纹没动)'
);

// ── 页面恢复有数据:复位、归零、不再报 ────────────────────────────
console.log('\n【二】页面恢复有数据后要自动复位');
const errsBefore = errors.length;
const snapsBefore = snaps.length;
await fetch(BASE + '/rows=1');
// 关键:此刻多半正卡在上一轮那 30 秒空等里,得等它走完这一轮才轮得到新页面
await sleep(40000);
const st2 = w1.getStatus();
const after = snaps.slice(snapsBefore);
check(st2.consecutiveEmpty === 0, '③ consecutiveEmpty 归零', String(st2.consecutiveEmpty));
// 注意不能断言 after 全部非空:改数据那一刻,正在跑的那一轮还卡在 30 秒空等里,
// 它收工时页面确实还是空的 —— 该轮标 empty 是**对的**。要断言的是「一旦采到数据,就不再标空」。
const firstOk = after.findIndex((s) => !s.empty);
check(firstOk >= 0, '③ 恢复后确实采到了数据', firstOk >= 0 ? '第 ' + (firstOk + 1) + ' 轮起' : '一轮都没有');
check(
    firstOk >= 0 && after.slice(firstOk).every((s) => !s.empty),
    '③ 采到数据之后的轮次不再标 empty',
    after.length + ' 轮里 ' + after.filter((s) => s.empty).length + ' 轮空(都在恢复之前)'
);
check(st2.lastRowCount === 2, '③ 正常轮次采到 2 行', String(st2.lastRowCount));
check(errors.length === errsBefore, '③ 有数据的轮次不误报', errors.length - errsBefore + ' 条新错误');
await w1.stop();

// ══ 三、single 模式:采到一行,但字段全空 ════════════════════════════
console.log('\n【三】single 恒返回一行 —— 只看行数永远发现不了');
const snaps3 = [];
const errors3 = [];
const w3 = new PassiveWatcher({
    external: EXTERNAL,
    url: BASE + '/watch',
    extract: {
        mode: 'single',
        fields: [{ name: '总额', selector: '#nonexistent-total', type: 'text' }],
    },
    intervalMs: 1000,
    refresh: 'reload',
    emptyAlertRounds: 2,
    onSnapshot: (info) => snaps3.push(info),
    onError: (m) => errors3.push(m),
});
await w3.start();
await sleep(6000);
const rowsSeen = snaps3.length > 0 ? snaps3[snaps3.length - 1].rows.length : 0;
check(rowsSeen === 1, '④ 确实采到了 1 行(行数看不出任何问题)', rowsSeen + ' 行');
check(snaps3.length > 0 && snaps3.every((s) => s.empty), '④ 但字段全空,仍被判为「什么也没采到」');
const e3 = errors3.filter((m) => m.includes('什么也没采到'));
check(e3.length === 1 && e3[0].includes('字段全是空的'), '④ 告警措辞点明是字段全空', (e3[0] || '').slice(0, 40));
await w3.stop();

// ══ 四、行键贯通到运行时:同一行改值应认成「改值」 ═══════════════════
console.log('\n【四】配了行键,改值才说得出「哪行哪字段变了」');
hasRows = true;
const changesKeyed = [];
const w4 = new PassiveWatcher({
    external: EXTERNAL,
    url: BASE + '/watch',
    extract: LIST_EXTRACT,
    intervalMs: 1000,
    refresh: 'reload',
    rowKey: '订单号',
    onChange: (info) => changesKeyed.push(info),
});
await w4.start();
await sleep(2500);
await fetch(BASE + '/bump');
await sleep(3000);
await w4.stop();

const d = changesKeyed[0]?.diff;
check(!!d, '⑤ 检出了一次变化', changesKeyed.length + ' 次');
check(d?.keyField === '订单号', '⑤ 用的是配置的行键', String(d?.keyField));
check(
    d?.changed.length === 1 && d.changed[0].key === 'T1' && d.changed[0].field === '金额',
    '⑤ 认成「T1 的金额变了」,而不是删一行加一行',
    d ? `${d.changed.length} 处改值 / 新增 ${d.added.length} / 移除 ${d.removed.length}` : ''
);
check(d?.added.length === 0 && d?.removed.length === 0, '⑤ 没有伪造出增删');
check(d?.massRemoval === false, '⑤ 正常改值不会被误判成批量丢失');

console.log('\n────────── 结论 ──────────');
console.log(`  通过 ${passed} 项,失败 ${failed} 项`);
try {
    proc.kill();
} catch {
    /* 关不掉就算了,进程随脚本结束 */
}
server.close();
try {
    fs.rmSync(udd, { recursive: true, force: true });
} catch {
    /* 临时目录被 Chrome 占着删不掉是常态,不影响结论 */
}
console.log(failed === 0 ? '✔ 静默失败已被堵住,行键也确实贯通到了运行时。' : '✘ 有断言未通过。');
process.exit(failed === 0 ? 0 : 1);
