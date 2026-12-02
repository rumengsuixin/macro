// 自检:MCP 的占位替换、路径限制、宏静态检查(macro_validate)、启动参数解析。纯逻辑,不开浏览器。
// 用法:npm run build && node scripts/verify-mcp-validate.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { substituteVars, findPlaceholders, validateMacro, prepareMacro } = require('../dist/mcp/validate.js');
const { checkAllowed, realResolve } = require('../dist/mcp/paths.js');
const { parseConfig } = require('../dist/mcp/config.js');

let failures = 0;
function check(cond, label) {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.log(`  ✗ ${label}`);
    }
}

const tmp = realResolve(fs.mkdtempSync(path.join(os.tmpdir(), 'verify-mcp-validate-')));
const rootDir = path.join(tmp, 'root');
const outside = path.join(tmp, 'outside');
fs.mkdirSync(path.join(rootDir, 'files'), { recursive: true });
fs.mkdirSync(outside, { recursive: true });
fs.writeFileSync(path.join(rootDir, 'files', 'a.txt'), 'a');
fs.writeFileSync(path.join(outside, 'secret.txt'), 's');
const roots = [rootDir];

try {
    console.log('① 占位替换');
    {
        const src = {
            name: '{{who}} 的宏',
            steps: [
                { type: 'fill', selector: '#u', value: '{{ who }}' },
                { type: 'goto', url: '{{base}}/login?n={{n}}&x={{missing}}' },
                { type: 'upload', selector: '#f', files: ['{{file}}'] },
            ],
            extract: { fields: [{ name: '{{who}}' }] },
        };
        const out = substituteVars(src, { who: '张三', base: 'http://h', n: 3, file: 'a.txt' });
        check(out.name === '张三 的宏', `顶层字符串替换(${out.name})`);
        check(out.steps[0].value === '张三', '名字两侧带空白也能替换');
        check(out.steps[1].url === 'http://h/login?n=3&x={{missing}}', `数字转文字、没提供的保留原样(${out.steps[1].url})`);
        check(out.steps[2].files[0] === 'a.txt', '数组里的字符串也替换');
        check(out.extract.fields[0].name === '张三', '嵌套对象也替换');
        check(src.steps[0].value === '{{ who }}', '不改原对象');
        const v = substituteVars({ a: 'x' }, { k: '{{y}}' });
        check(v.a === 'x', '值里含 {{ 不出错');
        const ph = findPlaceholders(out.steps);
        check(ph.length === 1 && ph[0].name === 'missing' && ph[0].field === '[1].url', `找出剩下的占位及位置(${JSON.stringify(ph)})`);
    }

    console.log('② 路径限制');
    {
        check(!checkAllowed(path.join(rootDir, 'files', 'a.txt'), roots, 'x').error, '目录内的文件通过');
        check(!checkAllowed(rootDir, roots, 'x').error, '根目录本身通过');
        check(!checkAllowed(path.join(rootDir, 'not-yet', 'b.txt'), roots, 'x').error, '目录内还不存在的路径通过');
        const dotdot = checkAllowed(path.join(rootDir, 'files', '..', '..', 'outside', 'secret.txt'), roots, '参数 file');
        check(!!dotdot.error && dotdot.error.includes('参数 file') && dotdot.error.includes('不在允许的目录内'), `.. 绕出去被拒绝(${dotdot.error})`);
        check(!!checkAllowed(rootDir + '-evil', roots, 'x').error, '同名前缀的兄弟目录被拒绝');
        const link = path.join(rootDir, 'link-out');
        let linked = false;
        try {
            fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
            linked = true;
        } catch (e) {
            console.log(`    (建不了符号链接,跳过:${e.message})`);
        }
        if (linked) {
            check(!!checkAllowed(path.join(link, 'secret.txt'), roots, 'x').error, '符号链接指到外面被拒绝');
        }
        if (process.platform === 'win32') {
            const drive = rootDir[0].toUpperCase();
            const other = drive === 'Z' ? 'Y' : String.fromCharCode(drive.charCodeAt(0) + 1);
            check(!!checkAllowed(`${other}:\\x\\y.txt`, roots, 'x').error, `另一个盘符 ${other}: 被拒绝`);
            const flipped = rootDir[0] === rootDir[0].toUpperCase() ? rootDir.toLowerCase() : rootDir.toUpperCase();
            check(!checkAllowed(path.join(flipped, 'files', 'a.txt'), roots, 'x').error, '大小写不同仍算目录内');
        }
    }

    console.log('③ macro_validate 各类错误与警告');
    {
        const macro = {
            name: '坏宏',
            version: 1,
            extra: 1,
            steps: [
                { type: 'goto', url: 'http://x' },
                { type: 'jump', selector: '#a' },
                { type: 'click' },
                { type: 'assert', check: 'textEquals', selector: '#t' },
                { type: 'assert', check: 'nope' },
                { type: 'upload', selector: '#f', files: ['files/a.txt', '../outside/secret.txt', 'files/none.txt'] },
                { type: 'fill', selector: '#u', value: '{{user}}', colour: 'red' },
                { type: 'scroll', x: '1', y: 2 },
                { type: 'drag', selector: '#d', from: { x: 1, y: 1 } },
                { type: 'upload', files: ['files/a.txt'] },
                { type: 'assert', check: 'textMatches', selector: '#t', value: '([' },
                { type: 'assert', check: 'urlContains', value: '/ok' },
            ],
            extract: { fileName: '{{date}}.xlsx' },
        };
        const r = validateMacro(macro, rootDir, roots);
        const has = (list, step, field, word) =>
            list.some((i) => i.step === step && (field === null || i.field === field) && i.message.includes(word));
        check(r.ok === false, '有错误时 ok=false');
        check(r.errors.every((e) => e.step !== 1), '第 1 步没问题');
        check(has(r.errors, 2, 'type', '不认识的步骤类型'), '不认识的步骤类型(第 2 步)');
        check(has(r.errors, 3, 'selector', '缺少必填字段'), '缺必填字段(第 3 步 selector)');
        check(has(r.errors, 4, 'value', 'textEquals 必须填 value'), '检查缺它要的字段(第 4 步)');
        check(has(r.errors, 5, 'check', '不认识'), '不认识的检查种类(第 5 步)');
        check(!has(r.errors, 6, 'files[0]', ''), '目录内存在的上传文件通过');
        check(has(r.errors, 6, 'files[1]', '不在允许的目录内'), '上传文件超出允许目录(第 6 步)');
        check(has(r.errors, 6, 'files[2]', '上传文件不存在'), '上传文件不存在(第 6 步)');
        check(has(r.errors, 7, 'value', '{{user}}'), '没替换的占位(第 7 步)');
        check(has(r.warnings, 7, 'colour', '未知字段'), '未知字段记为警告(第 7 步)');
        check(has(r.errors, 8, 'x', '应该是数字'), '字段类型不对(第 8 步)');
        check(has(r.errors, 9, 'from', 'from 和 to'), '元素内划动缺 to(第 9 步)');
        check(has(r.errors, 10, 'selector', '至少要给一个'), '上传缺 selector 和 trigger(第 10 步)');
        check(has(r.errors, 11, 'value', '正则'), '正则写错(第 11 步)');
        check(r.errors.every((e) => e.step !== 12), 'urlContains 不需要 selector(第 12 步)');
        check(r.warnings.some((w) => !w.step && w.field === 'extra'), '顶层未知字段警告');
        check(r.warnings.some((w) => w.field === 'extract.fileName' && w.message.includes('{{date}}')), 'extract 里的占位只警告');

        const r2 = validateMacro({ steps: 'x' }, rootDir, roots);
        check(r2.errors.some((e) => e.field === 'name') && r2.errors.some((e) => e.field === 'version'), '缺 name / version 报错');
        check(r2.errors.some((e) => e.field === 'steps' && e.message.includes('数组')), 'steps 不是数组报错');

        const r3 = validateMacro({ name: 'a', version: 1, steps: [] }, outside, roots);
        check(r3.errors.some((e) => e.field === 'baseDir'), 'baseDir 超出允许目录报错');
    }

    console.log('④ prepareMacro:file / macro 二选一、相对路径、vars、assertOnFail 覆盖');
    {
        const sub = path.join(rootDir, 'macros');
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(
            path.join(sub, 'm.json'),
            JSON.stringify({
                name: 'm',
                version: 1,
                baseDir: '..',
                steps: [{ type: 'upload', selector: '#f', files: ['files/{{f}}'] }],
            })
        );
        const p = prepareMacro({ file: 'macros/m.json', vars: { f: 'a.txt' }, assertOnFail: 'continue' }, roots);
        check(p.report.ok, `file 方式 + vars 通过(${JSON.stringify(p.report.errors)})`);
        check(p.baseDir === rootDir, `相对 baseDir 按宏文件目录解析(${p.baseDir})`);
        check(p.macro.assertOnFail === 'continue', 'assertOnFail 被覆盖');
        const pNoVar = prepareMacro({ file: 'macros/m.json' }, roots);
        check(!pNoVar.report.ok && pNoVar.report.errors.some((e) => e.message.includes('{{f}}')), '不给 vars 报占位没替换');
        const pInline = prepareMacro({ macro: { name: 'i', version: 1, steps: [{ type: 'upload', selector: '#f', files: ['files/a.txt'] }] } }, roots);
        check(pInline.report.ok && pInline.baseDir === rootDir, 'macro 方式没写 baseDir 用第一个允许目录');
        const pStr = prepareMacro({ macro: JSON.stringify({ name: 's', version: 1, steps: [] }) }, roots);
        check(pStr.report.ok, 'macro 传 JSON 字符串也行');
        const err = (fn) => {
            try {
                fn();
                return '';
            } catch (e) {
                return e.message;
            }
        };
        check(err(() => prepareMacro({}, roots)).includes('二选一'), 'file 和 macro 都没给报错');
        check(err(() => prepareMacro({ file: 'x.json', macro: {} }, roots)).includes('二选一'), 'file 和 macro 都给了报错');
        check(err(() => prepareMacro({ file: path.join(outside, 'secret.txt') }, roots)).includes('不在允许的目录内'), '宏文件超出允许目录报错');
        check(err(() => prepareMacro({ file: 'nope.json' }, roots)).includes('读不了宏文件'), '宏文件不存在报错');
        fs.writeFileSync(path.join(rootDir, 'bad.json'), '{oops');
        check(err(() => prepareMacro({ file: 'bad.json' }, roots)).includes('不是合法 JSON'), '宏文件不是 JSON 报错');
    }

    console.log('⑤ 启动参数');
    {
        const c = parseConfig([], {}, rootDir);
        check(c.rootsDefaulted && c.allowedRoots[0] === rootDir, '没写 allowedRoots 用启动目录');
        check(c.outputDir === path.join(rootDir, '.macro-mcp'), '输出目录缺省在第一个允许目录下');
        check(c.browser === 'chrome' && c.headless === false && c.maxConcurrent === 1, '浏览器 chrome、有头、同时 1 个');
        const c2 = parseConfig(
            ['--allowed-root', rootDir, '--allowed-root', outside, '--output-dir', 'o', '--browser', 'chromium', '--headless', '--max-concurrent', '2'],
            { MACRO_MCP_BROWSER: 'chrome' },
            tmp
        );
        check(c2.allowedRoots.length === 2 && !c2.rootsDefaulted, '多个允许目录');
        check(c2.outputDir === path.join(tmp, 'o') && c2.browser === 'chromium' && c2.headless && c2.maxConcurrent === 2, '命令行优先于环境变量');
        const c3 = parseConfig([], { MACRO_MCP_ALLOWED_ROOTS: [rootDir, outside].join(path.delimiter), MACRO_MCP_HEADLESS: '1', MACRO_MCP_MAX_CONCURRENT: '3' }, tmp);
        check(c3.allowedRoots.length === 2 && c3.headless && c3.maxConcurrent === 3, '环境变量生效');
        const err = (argv, env = {}) => {
            try {
                parseConfig(argv, env, tmp);
                return '';
            } catch (e) {
                return e.message;
            }
        };
        check(err(['--allowed-root', path.join(tmp, 'nope')]).includes('不存在'), '允许目录不存在报错');
        check(err(['--browser', 'firefox']).includes('chrome 或 chromium'), '浏览器选项不对报错');
        check(err(['--max-concurrent', '0']).includes('不小于 1'), '同时运行数不对报错');
        check(err(['--what']).includes('不认识的参数'), '不认识的参数报错');
        check(err([], { MACRO_MCP_HEADLESS: 'yes' }).includes('只能是 1 或 0'), 'MACRO_MCP_HEADLESS 不对报错');
    }
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? '\n全部通过。' : `\n失败 ${failures} 项。`);
process.exit(failures === 0 ? 0 : 1);
