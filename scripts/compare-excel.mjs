// 逐格对比两份 Excel(新旧两版回放导出的结果),报出所有不一致的格子。
//
//   node scripts/compare-excel.mjs <A.xlsx> <B.xlsx>
//   node scripts/compare-excel.mjs --latest <宏名>     取 exports/ 里该宏最新的两份导出来比
//
// 退出码:0 = 完全一致;1 = 有差异;2 = 参数 / 文件有问题。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ExcelJS = require('exceljs');
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const argv = process.argv.slice(2);
let files;
if (argv[0] === '--latest') {
    const name = argv[1];
    const dir = path.join(root, 'exports');
    if (!name || !fs.existsSync(dir)) {
        console.error('用法:node scripts/compare-excel.mjs --latest <宏名>(在 exports/ 里找该宏最新的两份)');
        process.exit(2);
    }
    const hits = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith(name) && f.endsWith('.xlsx'))
        .map((f) => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
    if (hits.length < 2) {
        console.error(`exports/ 里以「${name}」开头的导出只有 ${hits.length} 份,至少要两份才能比。`);
        process.exit(2);
    }
    files = [hits[1].f, hits[0].f]; // 先旧后新
} else if (argv.length === 2) {
    files = argv;
} else {
    console.error('用法:node scripts/compare-excel.mjs <A.xlsx> <B.xlsx>  或  --latest <宏名>');
    process.exit(2);
}
for (const f of files) {
    if (!fs.existsSync(f)) {
        console.error(`文件不存在:${f}`);
        process.exit(2);
    }
}

/** 读成 { 表名: 二维数组 },格子值统一成可比较的字符串(数字、日期、文本各自保留类型标记) */
async function load(file) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const sheets = {};
    wb.eachSheet((ws) => {
        const rows = [];
        ws.eachRow({ includeEmpty: true }, (row, r) => {
            const cells = [];
            row.eachCell({ includeEmpty: true }, (cell, c) => {
                const v = cell.value;
                cells[c - 1] = v instanceof Date ? `日期:${v.toISOString()}` : `${typeof v}:${v === null ? '' : JSON.stringify(v)}`;
            });
            rows[r - 1] = cells;
        });
        sheets[ws.name] = rows;
    });
    return sheets;
}

const [a, b] = await Promise.all(files.map(load));
console.log(`A:${files[0]}\nB:${files[1]}\n`);
const diffs = [];
const names = [...new Set([...Object.keys(a), ...Object.keys(b)])];
for (const name of names) {
    if (!a[name] || !b[name]) {
        diffs.push(`工作表「${name}」只在 ${a[name] ? 'A' : 'B'} 里有`);
        continue;
    }
    const ra = a[name];
    const rb = b[name];
    if (ra.length !== rb.length) {
        diffs.push(`工作表「${name}」行数不同:A ${ra.length} 行 / B ${rb.length} 行`);
    }
    for (let r = 0; r < Math.max(ra.length, rb.length); r += 1) {
        const ca = ra[r] || [];
        const cb = rb[r] || [];
        for (let c = 0; c < Math.max(ca.length, cb.length); c += 1) {
            if ((ca[c] ?? '') !== (cb[c] ?? '')) {
                const head = (ra[0] || [])[c] ?? `第 ${c + 1} 列`;
                diffs.push(`「${name}」第 ${r + 1} 行 ${head}:A ${ca[c] ?? '(空)'} / B ${cb[c] ?? '(空)'}`);
            }
        }
    }
}

const cellCount = names.reduce((n, s) => n + (a[s] || []).reduce((m, row) => m + (row?.length || 0), 0), 0);
if (diffs.length === 0) {
    console.log(`✅ 两份完全一致(${names.length} 个工作表,共 ${cellCount} 格)。`);
    process.exit(0);
}
console.log(`❌ 有 ${diffs.length} 处不一致:`);
for (const d of diffs) {
    console.log(`  ${d}`);
}
process.exit(1);
