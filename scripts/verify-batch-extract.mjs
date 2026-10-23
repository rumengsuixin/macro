// 列表「整批取值」与修改前「逐格取值」逐格一致自检。
// 背景:列表提取原先每项每字段先 count 再取值,100 行 × 10 列要和浏览器往返 2000 次;现改为把选择器
// 交给浏览器页内一次取完,浏览器认不得的写法(:text-is / xpath= …)与原生没找到的格子(Shadow DOM)
// 再交回 Playwright 逐格补问。这里把修改前的逐格算法原样写在本文件当参照,与新的 extract() 逐格对比。
//
// 专用测试页 extract-test-server.mjs 里放了各种刁钻情况(见该文件头)。
// 覆盖:list / list-detail(一项一行与 1:N 展开)/ 追加式加载更多从中间开始取 / SVG 取文字的报错 / 提速。
//
// 用法:npm run build 后 node scripts/verify-batch-extract.mjs
//   本机缺 headless_shell 时前置 PLAYWRIGHT_BROWSERS_PATH=<repo>/build/ms-playwright
import { createRequire } from 'node:module';
import http from 'node:http';
import { startExtractTestServer, ROWS } from './extract-test-server.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { extract } = require('../dist/core/extractor.js');
const { cleanFieldValue } = require('../dist/core/field-transform.js');

const out = (s) => process.stdout.write(`${s}\n`);
console.log = () => {};
console.error = () => {};

let failed = 0;
function assert(cond, msg) {
    out(`  ${cond ? '✅' : '❌'} ${msg}`);
    if (!cond) {
        failed += 1;
    }
}

// ---------- 修改前的逐格算法(原样搬来作参照) ----------
async function oldRaw(locator, field) {
    if ((await locator.count()) === 0) {
        return '';
    }
    switch (field.type) {
        case 'text':
            return (await locator.innerText()) ?? '';
        case 'html':
            return (await locator.innerHTML()) ?? '';
        case 'attr':
            return (await locator.getAttribute(field.attr ?? '')) ?? '';
        case 'href':
            return (await locator.getAttribute('href')) ?? '';
        case 'src':
            return (await locator.getAttribute('src')) ?? '';
        default:
            return '';
    }
}
const oldValue = async (locator, field) => cleanFieldValue(field, await oldRaw(locator, field));
async function oldRowsOf(items, fields, start = 0, base = {}) {
    const rows = [];
    const count = await items.count();
    for (let i = Math.max(0, start); i < count; i += 1) {
        const item = items.nth(i);
        const row = { ...base };
        for (const f of fields) {
            row[f.name] = await oldValue(f.selector ? item.locator(f.selector).first() : item, f);
        }
        rows.push(row);
    }
    return rows;
}
async function oldListDetail(page, cfg) {
    const items = page.locator(cfg.listSelector);
    const count = await items.count();
    const collected = [];
    for (let i = 0; i < count; i += 1) {
        const item = items.nth(i);
        const row = {};
        for (const f of cfg.fields) {
            row[f.name] = await oldValue(f.selector ? item.locator(f.selector).first() : item, f);
        }
        const lf = cfg.fields.find((f) => f.name === cfg.detailLinkField);
        const linkLoc = lf && lf.selector ? item.locator(lf.selector).first() : item;
        const href = (await linkLoc.count()) ? (await linkLoc.getAttribute('href')) ?? '' : '';
        collected.push({ row, detailUrl: href ? new URL(href, page.url()).toString() : '' });
    }
    const rows = [];
    for (const { row, detailUrl } of collected) {
        const fillDefaults = (r) => {
            for (const f of cfg.detailFields) {
                if (!(f.name in r)) {
                    r[f.name] = cleanFieldValue(f, '');
                }
            }
            return r;
        };
        if (!detailUrl) {
            rows.push(fillDefaults(row));
            continue;
        }
        await page.goto(detailUrl, { waitUntil: 'domcontentloaded' });
        if (cfg.detailListSelector) {
            const subs = page.locator(cfg.detailListSelector);
            if ((await subs.count()) === 0) {
                rows.push(fillDefaults({ ...row }));
            } else {
                rows.push(...(await oldRowsOf(subs, cfg.detailFields, 0, row)));
            }
        } else {
            for (const f of cfg.detailFields) {
                row[f.name] = await oldValue(page.locator(f.selector).first(), f);
            }
            rows.push(row);
        }
    }
    return rows;
}

/** 逐格对比两组行,返回不一致的描述(最多列 5 条) */
function diffRows(a, b) {
    const issues = [];
    if (a.length !== b.length) {
        issues.push(`行数不同:新 ${a.length} / 旧 ${b.length}`);
    }
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
        const keys = new Set([...Object.keys(a[i]), ...Object.keys(b[i])]);
        for (const k of keys) {
            if (a[i][k] !== b[i][k]) {
                issues.push(`第 ${i + 1} 行「${k}」:新 ${JSON.stringify(a[i][k])?.slice(0, 60)} / 旧 ${JSON.stringify(b[i][k])?.slice(0, 60)}`);
            }
        }
        if (JSON.stringify(Object.keys(a[i])) !== JSON.stringify(Object.keys(b[i]))) {
            issues.push(`第 ${i + 1} 行列顺序不同`);
        }
    }
    return issues;
}
function report(label, a, b) {
    const issues = diffRows(a, b);
    for (const s of issues.slice(0, 5)) {
        out(`    ${s}`);
    }
    const cells = a.reduce((n, r) => n + Object.keys(r).length, 0);
    assert(issues.length === 0, `${label}:${a.length} 行、${cells} 格,新旧逐格一致`);
}

// ---------- 字段:原生写法、特有写法、缺格子、Shadow DOM、各种类型混在一起 ----------
const LIST_FIELDS = [
    { name: '名称', selector: 'td.name', type: 'text' },
    { name: '名称原样', selector: 'td.name', type: 'text', transform: [] },
    { name: '名称压空白', selector: 'td.name', type: 'text', transform: [{ op: 'collapseWhitespace' }] },
    { name: '第一个span', selector: 'span', type: 'text' },
    { name: '金额', selector: 'td.amount', type: 'text', transform: [{ op: 'stripThousands' }, { op: 'number', decimals: 1 }] },
    { name: '链接', selector: 'td.link a', type: 'href' },
    { name: '链接文字', selector: 'td.link a', type: 'text', default: '无' },
    { name: '图片', selector: 'img.pic', type: 'src' },
    { name: '状态', selector: 'span.st', type: 'attr', attr: 'data-state' },
    { name: '标题属性', selector: 'span.st', type: 'attr', attr: 'title' },
    { name: '不存在属性', selector: 'span.st', type: 'attr', attr: 'data-nope' },
    { name: '属性名留空', selector: 'span.st', type: 'attr' },
    { name: 'HTML', selector: 'td.htmlcell', type: 'html' },
    { name: '可见性', selector: 'td.vis', type: 'text' },
    { name: '全空白', selector: 'td.blank', type: 'text', default: '空' },
    { name: '影子', selector: '.inshadow', type: 'text' },
    { name: '不存在', selector: '.does-not-exist', type: 'text', default: 'N/A' },
    { name: '整行文字', selector: '', type: 'text' },
    { name: '整行HTML', selector: '', type: 'html' },
    { name: '单号(text-is)', selector: 'td.labels div:has(strong.lbl:text-is("Sipariş No")) span.val', type: 'text' },
    { name: '金额(has-text)', selector: 'td.labels div:has-text("Tutar") span.val', type: 'text' },
    { name: 'xpath', selector: 'xpath=.//td[@class="amount"]', type: 'text' },
    { name: '链式>>', selector: 'td.link >> a', type: 'href' },
    { name: 'nth-child', selector: 'td:nth-child(2)', type: 'text' },
    { name: ':scope', selector: ':scope > td.status', type: 'text' },
    { name: '匹配自身', selector: 'tr', type: 'text', default: '无' },
    { name: '原生:has', selector: 'td:has(> img.pic)', type: 'html', default: '无图' },
];

const { server, base } = await startExtractTestServer(0);
out(`专用测试页:${base}/list`);
const browser = await chromium.launch();
const page = await browser.newPage();

out('\n① list 模式');
await page.goto(`${base}/list`);
await page.waitForFunction(() => document.querySelector('x-card')?.shadowRoot);
{
    const cfg = { mode: 'list', listSelector: 'tr.row', fields: LIST_FIELDS };
    const newRows = await extract(page, cfg);
    const oldRows = await oldRowsOf(page.locator(cfg.listSelector), cfg.fields);
    report('27 种字段混用', newRows, oldRows);
    assert(newRows.length === ROWS, `共 ${ROWS} 行`);
    assert(newRows[0]['影子'] === '影子 0', 'Shadow DOM 组件内的元素照样取到(原生找不到 → 交回 Playwright)');
    assert(newRows[0]['单号(text-is)'] === 'SN-0' && newRows[0]['金额(has-text)'] === 'T-0', 'Playwright 特有写法照样取到');
    assert(newRows[5]['名称原样'].includes('L'.repeat(5000)), '超长文本完整,不截断');
}

out('\n② SVG 上取文字:新旧报同样的错');
{
    const cfg = { mode: 'list', listSelector: 'tr.row', fields: [{ name: '图标', selector: 'svg.ico', type: 'text' }] };
    const msgOf = async (fn) => {
        try {
            await fn();
            return '(没报错)';
        } catch (e) {
            return String(e.message).split('\n')[0];
        }
    };
    const a = await msgOf(() => extract(page, cfg));
    const b = await msgOf(() => oldRowsOf(page.locator(cfg.listSelector), cfg.fields));
    assert(a === b && a !== '(没报错)', `都报错且错误一致:${a.slice(0, 70)}`);
}

out('\n③ 追加式「加载更多」:第二批从中间开始取');
{
    await page.goto(`${base}/more`);
    await page.waitForFunction(() => document.querySelector('x-card')?.shadowRoot);
    const cfg = { mode: 'list', listSelector: 'tr.row', fields: LIST_FIELDS };
    const newRows = await extract(page, cfg, {
        totalPages: 2,
        appendMode: true,
        turnPage: async () => {
            await page.click('#more');
        },
    });
    await page.waitForFunction(() => document.querySelectorAll('x-card').length > 0 && [...document.querySelectorAll('x-card')].every((c) => c.shadowRoot));
    const oldRows = await oldRowsOf(page.locator(cfg.listSelector), cfg.fields);
    report('两批合计', newRows, oldRows);
    assert(newRows.map((r) => r['单号(text-is)']).join() === oldRows.map((r) => r['单号(text-is)']).join(), '补问的格子(特有写法)对号入座,没有错位到别的行');
    assert(newRows.map((r) => r['影子']).join() === oldRows.map((r) => r['影子']).join(), '补问的格子(Shadow DOM)对号入座');
}

out('\n④ list-detail:一项一行');
const DETAIL_BASE = {
    mode: 'list-detail',
    listSelector: 'tr.row',
    detailLinkField: '链接',
    fields: [
        { name: '名称', selector: 'td.name', type: 'text' },
        { name: '链接', selector: 'td.link a', type: 'href' },
        { name: '单号', selector: 'td.labels div:has(strong.lbl:text-is("Sipariş No")) span.val', type: 'text' },
        { name: '影子', selector: '.inshadow', type: 'text' },
    ],
};
{
    const cfg = {
        ...DETAIL_BASE,
        detailFields: [
            { name: '详情标题', selector: 'h1.title', type: 'text' },
            { name: '描述', selector: 'p.desc', type: 'text' },
            { name: '缺', selector: '.nope', type: 'text', default: '-' },
        ],
    };
    await page.goto(`${base}/list`);
    await page.waitForFunction(() => document.querySelector('x-card')?.shadowRoot);
    const newRows = await extract(page, cfg);
    await page.goto(`${base}/list`);
    await page.waitForFunction(() => document.querySelector('x-card')?.shadowRoot);
    const oldRows = await oldListDetail(page, cfg);
    report('列表字段 + 详情链接 + 详情字段', newRows, oldRows);
}

out('\n⑤ list-detail:详情页 1:N 展开(含 0 条子项的详情页)');
{
    const cfg = {
        ...DETAIL_BASE,
        detailListSelector: 'li.line',
        detailFields: [
            { name: '商品', selector: 'span.ln', type: 'text' },
            { name: '价格', selector: 'em.pr', type: 'text', transform: [{ op: 'number', decimals: 2 }] },
            { name: '代码(text-is)', selector: 'div:has(strong.lbl:text-is("Kod")) span.val', type: 'text' },
            { name: '子项本身', selector: '', type: 'text' },
        ],
    };
    await page.goto(`${base}/list`);
    await page.waitForFunction(() => document.querySelector('x-card')?.shadowRoot);
    const newRows = await extract(page, cfg);
    await page.goto(`${base}/list`);
    await page.waitForFunction(() => document.querySelector('x-card')?.shadowRoot);
    const oldRows = await oldListDetail(page, cfg);
    report('1:N 展开', newRows, oldRows);
    assert(newRows.some((r) => r['代码(text-is)'].startsWith('K-')), '子项里的特有写法字段取到了值');
}

out('\n⑥ 提速:100 行 × 10 列(全是原生写法)');
{
    const R = 100;
    const C = 10;
    const html = `<!doctype html><meta charset="utf-8"><table>${Array.from(
        { length: R },
        (_, r) => `<tr class="r">${Array.from({ length: C }, (_, c) => `<td class="c${c}">值${r}-${c}</td>`).join('')}</tr>`
    ).join('')}</table>`;
    const big = http.createServer((_q, s) => {
        s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        s.end(html);
    });
    await new Promise((r) => big.listen(0, '127.0.0.1', r));
    await page.goto(`http://127.0.0.1:${big.address().port}/`);
    const cfg = { mode: 'list', listSelector: 'tr.r', fields: Array.from({ length: C }, (_, c) => ({ name: `f${c}`, selector: `td.c${c}`, type: 'text' })) };
    let t = Date.now();
    const newRows = await extract(page, cfg);
    const tNew = Date.now() - t;
    t = Date.now();
    const oldRows = await oldRowsOf(page.locator(cfg.listSelector), cfg.fields);
    const tOld = Date.now() - t;
    big.close();
    out(`    修改前 ${tOld} 毫秒,修改后 ${tNew} 毫秒`);
    report('结果', newRows, oldRows);
    assert(tNew * 10 < tOld, `修改后至少快 10 倍(实际约 ${Math.round(tOld / Math.max(tNew, 1))} 倍)`);
}

await browser.close();
server.close();
if (failed > 0) {
    out(`\n❌ 未通过 ${failed} 项`);
    process.exit(1);
}
out('\n✅ 全部通过');
process.exit(0);
