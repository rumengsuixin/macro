#!/usr/bin/env node
/**
 * 旁路监听的「陪练页」—— 一个跑在 http://127.0.0.1:8891/ 的本地假订单页。
 *
 * 存在的意义:体验旁路监听时得有一个**数据真的会变**的目标页,否则看不出
 * 「变化检出 / 行级 diff / 空采集告警 / 下载捕获」到底有没有干活。
 *
 * 特点:
 *   · 零依赖、单文件,`node scripts/watch-demo-server.mjs` 起,Ctrl+C 停;不想要了直接删这个文件。
 *   · 数据存在**服务端**——监听窗口每轮重新导航时读到的才是新值(存客户端就只是重新渲染同一份)。
 *   · 页面上自带按钮手动制造各种变化,也可开自动变化;并把现成的采集规则印在页面上供复制。
 *
 * 不进自检体系:它是给人用的陪练,不是断言机器。
 */

import http from 'node:http';

const PORT = 8891;
const AUTO_MS = 20000;

/** 服务端状态:监听窗口每轮导航读到的就是这里 */
let rows = [];
let seq = 0;
let lastChange = '(尚未变化)';
let autoTimer = null;

const 商品池 = ['蓝牙耳机', '机械键盘', '显示器支架', '人体工学椅', '固态硬盘', '桌面台灯', 'USB 扩展坞'];
const 状态池 = ['待付款', '已付款', '已发货', '已签收', '已退款'];

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const money = () => '￥' + (Math.random() * 900 + 100).toFixed(2);
const now = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

function newRow() {
    seq += 1;
    return {
        no: 'A' + String(1000 + seq),
        name: pick(商品池),
        amount: money(),
        status: pick(状态池),
    };
}

function reset() {
    seq = 0;
    rows = [newRow(), newRow(), newRow(), newRow(), newRow()];
    lastChange = now() + ' 重置为 5 行';
}

/** 各种「制造变化」的花样;每一种都对应旁路监听要能识别出来的一类情况 */
const 动作 = {
    change() {
        if (rows.length === 0) return '没有行可改';
        const r = pick(rows);
        const 旧 = r.amount;
        r.amount = money();
        return `改了 ${r.no} 的金额:${旧} → ${r.amount}`;
    },
    status() {
        if (rows.length === 0) return '没有行可改';
        const r = pick(rows);
        const 旧 = r.status;
        r.status = pick(状态池.filter((s) => s !== 旧));
        return `改了 ${r.no} 的状态:${旧} → ${r.status}`;
    },
    add() {
        const r = newRow();
        rows.push(r);
        return `新增一行 ${r.no}`;
    },
    remove() {
        if (rows.length === 0) return '没有行可删';
        const r = rows.splice(Math.floor(Math.random() * rows.length), 1)[0];
        return `删掉一行 ${r.no}`;
    },
    blank() {
        // 「有行但字段全空」——专治静默失败的那条告警,行数看着正常、其实什么也没采到。
        // 必须连订单号一起清:那条判据要求**每一行的每个字段都空**,留一列有值就不算空采集。
        rows.forEach((r) => {
            r.no = '';
            r.name = '';
            r.amount = '';
            r.status = '';
        });
        return '把所有行的所有字段清空了(行还在,连订单号也空)';
    },
    clear() {
        rows = [];
        return '清空了整张表(整批消失,应触发疑似丢失)';
    },
    reset() {
        reset();
        return '重置为 5 行';
    },
};

function mutate(op) {
    const fn = 动作[op];
    if (!fn) return '未知操作:' + op;
    const 说明 = fn();
    lastChange = now() + ' ' + 说明;
    console.log('[陪练页] ' + 说明);
    return 说明;
}

function toggleAuto() {
    if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
        console.log('[陪练页] 自动变化:关');
        return false;
    }
    autoTimer = setInterval(() => mutate(pick(['change', 'status', 'add', 'remove'])), AUTO_MS);
    console.log(`[陪练页] 自动变化:开(每 ${AUTO_MS / 1000} 秒随机变一处)`);
    return true;
}

const 采集规则 = JSON.stringify(
    {
        mode: 'list',
        listSelector: '#orders tbody tr',
        fields: [
            { name: '订单号', selector: '.c-no', type: 'text' },
            { name: '商品', selector: '.c-name', type: 'text' },
            { name: '金额', selector: '.c-amount', type: 'text' },
            { name: '状态', selector: '.c-status', type: 'text' },
        ],
    },
    null,
    0
);

const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function renderPage(autoDownload) {
    const trs = rows
        .map(
            (r) =>
                `<tr><td class="c-no">${esc(r.no)}</td><td class="c-name">${esc(r.name)}</td>` +
                `<td class="c-amount">${esc(r.amount)}</td><td class="c-status">${esc(r.status)}</td></tr>`
        )
        .join('\n');
    const 空表 = rows.length === 0 ? '<p class="empty">表里一行也没有。</p>' : '';
    return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<title>旁路监听陪练页 · 假订单</title>
<style>
    body { font-family: "Microsoft YaHei", system-ui, sans-serif; margin: 24px; color: #222; background: #fafafa; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .meta { color: #666; font-size: 13px; margin-bottom: 16px; }
    table { border-collapse: collapse; background: #fff; min-width: 520px; }
    th, td { border: 1px solid #ddd; padding: 6px 12px; font-size: 14px; text-align: left; }
    th { background: #f0f2f5; }
    .empty { color: #999; }
    .ops { margin: 16px 0; display: flex; flex-wrap: wrap; gap: 8px; }
    button, a.btn { padding: 6px 12px; font-size: 13px; cursor: pointer; border: 1px solid #ccc;
        background: #fff; border-radius: 4px; color: #222; text-decoration: none; }
    button:hover, a.btn:hover { background: #eef4ff; }
    pre { background: #fff; border: 1px solid #ddd; padding: 10px; font-size: 12px;
        white-space: pre-wrap; word-break: break-all; max-width: 760px; }
    .hint { color: #666; font-size: 13px; line-height: 1.7; max-width: 760px; }
</style></head>
<body>
    <h1>假订单列表(旁路监听陪练页)</h1>
    <div class="meta">共 ${rows.length} 行 · 最近一次变化:${esc(lastChange)} · 自动变化:${autoTimer ? '开' : '关'} · 本次渲染 ${now()}</div>

    <table id="orders">
        <thead><tr><th>订单号</th><th>商品</th><th>金额</th><th>状态</th></tr></thead>
        <tbody>
${trs}
        </tbody>
    </table>
    ${空表}

    <div class="ops">
        <button data-op="change">改一行金额</button>
        <button data-op="status">改一行状态</button>
        <button data-op="add">新增一行</button>
        <button data-op="remove">删掉一行</button>
        <button data-op="blank" title="连订单号一起清空 —— 空采集告警的判据是「每一行的每个字段都空」,留一列有值就不算">所有字段清空(留行)</button>
        <button data-op="clear">清空整张表</button>
        <button data-op="reset">重置为 5 行</button>
        <button data-op="auto">自动变化:${autoTimer ? '关掉' : '打开'}</button>
        <a class="btn" href="/export.csv">⬇ 导出 CSV</a>
    </div>

    <div class="hint">
        采集规则(复制到旁路监听面板的「采集规则」;「行键字段」填 <code>订单号</code>):
    </div>
    <pre id="rule">${esc(采集规则)}</pre>
    <div class="hint">
        想体验下载捕获:把「被监听页」填成 <code>http://127.0.0.1:${PORT}/?dl=1</code>,页面每次载入会自己去下一份 CSV,
        监听面板的「下载捕获」填 <code>*export*</code> 即可把它接走(<strong>不要填 <code>*</code></strong>)。
    </div>

    <script>
        document.querySelectorAll('button[data-op]').forEach(function (b) {
            b.addEventListener('click', function () {
                fetch('/mutate?op=' + b.dataset.op, { method: 'POST' })
                    .then(function () { location.reload(); });
            });
        });
        ${autoDownload ? "var a = document.createElement('a'); a.href = '/export.csv'; a.download = ''; document.body.appendChild(a); a.click();" : ''}
    </script>
</body></html>`;
}

function renderCsv() {
    const head = '订单号,商品,金额,状态';
    const body = rows.map((r) => [r.no, r.name, r.amount, r.status].join(',')).join('\n');
    return '﻿' + head + '\n' + body + '\n';
}

reset();

const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    if (url.pathname === '/mutate') {
        const op = url.searchParams.get('op') || '';
        const 说明 = op === 'auto' ? '自动变化:' + (toggleAuto() ? '开' : '关') : mutate(op);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, message: 说明, rows: rows.length }));
        return;
    }
    if (url.pathname === '/export.csv') {
        const name = 'export-' + Date.now() + '.csv';
        console.log('[陪练页] 有人下载了 ' + name);
        res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="${name}"`,
        });
        res.end(renderCsv());
        return;
    }
    if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(renderPage(url.searchParams.get('dl') === '1'));
        return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('没这个地址');
});

server.on('error', (e) => {
    if (e && e.code === 'EADDRINUSE') {
        console.error(`[陪练页] 端口 ${PORT} 已被占用 —— 多半是上一次没关干净,或者别的程序占着。`);
        process.exit(1);
    }
    throw e;
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(`[陪练页] 已就绪:http://127.0.0.1:${PORT}/`);
    console.log('[陪练页] 页面上的按钮可手动制造变化;Ctrl+C 停止。');
});
