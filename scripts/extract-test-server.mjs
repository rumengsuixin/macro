// 提取功能专用测试网页服务(零依赖)。页面里故意放进各种刁钻情况,供「整批取值」与修改前逐格取值做逐格对比:
//   空白与换行 / display:none 与 visibility:hidden / <br> / emoji / 超长文本 / 缺格子 / 一格多匹配 /
//   相对链接 / 图片 / 自定义属性 / HTML 字段 / Shadow DOM 组件内元素 / Playwright 特有写法要找的标签值 /
//   SVG(取文字会报错)/ 详情页子列表(0 条、多条)。
//
// 单独启动:node scripts/extract-test-server.mjs  → http://127.0.0.1:8893/list(?n=200 可指定行数)
// 被自检引用:import { startExtractTestServer } from './extract-test-server.mjs'(端口 0 = 随机)
import http from 'node:http';
import { fileURLToPath } from 'node:url';

export const ROWS = 12;

function rowHtml(i) {
    const missingLink = i % 4 === 3;
    const missingPic = i % 3 === 2;
    const long = i === 5 ? 'L'.repeat(5000) : '';
    return `<tr class="row" data-i="${i}">
  <td class="name">  名称 ${i}
     <span class="sub">副标题\t${i}</span><span style="display:none">隐藏${i}</span><br>第二行 😀${long}  </td>
  <td class="amount">${(i * 1234.5).toLocaleString('en-US')}</td>
  <td class="link">${missingLink ? '无链接' : `<a href="/detail/${i}">详情 ${i}</a><a href="/other/${i}">另一个</a>`}</td>
  <td class="pic">${missingPic ? '' : `<img class="pic" src="/img/${i}.png" alt="图${i}">`}</td>
  <td class="status"><span class="st" data-state="${i % 2 ? 'on' : 'off'}" title="状态${i}">${i % 2 ? '开' : '关'}</span></td>
  <td class="htmlcell"><b>粗${i}</b> &amp; <i>斜</i></td>
  <td class="vis"><span style="visibility:hidden">看不见${i}</span>看得见</td>
  <td class="blank">   </td>
  <td class="shadow"><x-card data-n="${i}"></x-card></td>
  <td class="labels">
    <div><strong class="lbl">Sipariş No</strong><span class="val">SN-${i}</span></div>
    <div><strong class="lbl">Tutar</strong><span class="val">T-${i}</span></div>
  </td>
  <td class="icon"><svg class="ico" width="10" height="10"><text>图标${i}</text></svg></td>
</tr>`;
}

/** 列表页;n = 行数(缺省 ROWS)。宏的手工对比可用 /list?n=200 拉大行数,让新旧版速度差肉眼可见 */
const listPageOf = (n) => `<!doctype html><meta charset="utf-8"><title>提取测试 · 列表</title>
<script>
customElements.define('x-card', class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = '<span class="inshadow">影子 ' + this.dataset.n + '</span>';
  }
});
</script>
<table id="t">${Array.from({ length: n }, (_, i) => rowHtml(i)).join('')}</table>`;
const listPage = listPageOf(ROWS);

// 追加式「加载更多」:先显示前一半,点 #more 把后一半追加到表尾(旧行留在原处)
const HALF = ROWS / 2;
const morePage = listPage
    .replace(Array.from({ length: ROWS }, (_, i) => rowHtml(i)).join(''), Array.from({ length: HALF }, (_, i) => rowHtml(i)).join(''))
    + `<template id="rest">${Array.from({ length: HALF }, (_, i) => rowHtml(HALF + i)).join('')}</template>
<button id="more" onclick="document.querySelector('#t tbody').append(document.getElementById('rest').content.cloneNode(true)); this.remove();">加载更多</button>`;

function detailPage(i) {
    const lines = i === 6 ? 0 : 1 + (i % 2); // 第 6 项 0 条(覆盖「子列表未命中」,该项要等满 15 秒),其余 1~2 条
    const lis = Array.from(
        { length: lines },
        (_, k) => `<li class="line"><span class="ln">商品 ${i}-${k}</span> <em class="pr">${(k + 1) * 10}.5</em>
  <div><strong class="lbl">Kod</strong><span class="val">K-${i}-${k}</span></div></li>`
    ).join('');
    return `<!doctype html><meta charset="utf-8"><title>详情 ${i}</title>
<h1 class="title">  详情标题 ${i}  </h1><p class="desc">描述<br>${i}</p><ul>${lis}</ul>`;
}

export async function startExtractTestServer(port = 0) {
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const send = (body) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(body);
        };
        if (u.pathname === '/list') {
            const n = Number(u.searchParams.get('n'));
            return send(Number.isInteger(n) && n > 0 ? listPageOf(n) : listPage);
        }
        if (u.pathname === '/more') {
            return send(morePage);
        }
        const m = /^\/detail\/(\d+)$/.exec(u.pathname);
        if (m) {
            return send(detailPage(Number(m[1])));
        }
        res.writeHead(404);
        res.end('not found');
    });
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const { base } = await startExtractTestServer(8893);
    console.log(`提取测试页已启动:${base}/list(Ctrl+C 退出)`);
}
