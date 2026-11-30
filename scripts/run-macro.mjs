// 命令行回放一个宏,给出明确的通过 / 失败结果(供验收脚本、CI 调用)。
//
// 用法(先 npm run build):
//   node scripts/run-macro.mjs <宏文件.json> [选项]
//
// 选项:
//   --headless            无界面运行(等同环境变量 MACRO_HEADLESS=1)
//   --continue-on-fail    检查失败时记录下来接着跑(覆盖宏里的 assertOnFail;单步 onFail 仍优先)
//   --report <文件>       把完整结果(总结果 + 每条检查)写成 JSON 文件
//   --timeout <毫秒>      全局超时(缺省 60000)
//   --errors-dir <目录>   失败截图目录(缺省 项目根/errors)
//
// 退出码:0 = 通过;1 = 失败(回放出错或有检查没过);2 = 用法错误 / 宏文件读不了。
// 标准输出最后一行固定为「验收结果:通过」或「验收结果:失败」,便于 grep。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const argv = process.argv.slice(2);

function usage(msg) {
    if (msg) {
        console.error(msg);
    }
    console.error(
        '用法:node scripts/run-macro.mjs <宏文件.json> [--headless] [--continue-on-fail] ' +
            '[--report <文件>] [--timeout <毫秒>] [--errors-dir <目录>]'
    );
    process.exit(2);
}

const opts = { headless: false, continueOnFail: false, report: '', timeout: 0, errorsDir: '' };
let macroFile = '';
for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
        const v = argv[i + 1];
        if (v === undefined || v.startsWith('--')) {
            usage(`选项 ${a} 后面要跟一个值。`);
        }
        i += 1;
        return v;
    };
    if (a === '--headless') opts.headless = true;
    else if (a === '--continue-on-fail') opts.continueOnFail = true;
    else if (a === '--report') opts.report = next();
    else if (a === '--timeout') opts.timeout = Number(next());
    else if (a === '--errors-dir') opts.errorsDir = next();
    else if (a === '-h' || a === '--help') usage();
    else if (a.startsWith('--')) usage(`不认识的选项:${a}`);
    else if (!macroFile) macroFile = a;
    else usage(`多余的参数:${a}`);
}
if (!macroFile) {
    usage('缺少宏文件路径。');
}

const distRunner = path.join(root, 'dist', 'core', 'macro-runner.js');
if (!fs.existsSync(distRunner)) {
    console.error('找不到编译产物 dist/core/macro-runner.js,请先运行 npm run build。');
    process.exit(2);
}

let macro;
try {
    macro = JSON.parse(fs.readFileSync(path.resolve(macroFile), 'utf-8'));
} catch (e) {
    console.error(`读取宏文件失败:${e.message}`);
    process.exit(2);
}
if (!macro || !Array.isArray(macro.steps)) {
    console.error('宏文件格式不对:缺少 steps 数组。');
    process.exit(2);
}
// 上传步骤的相对路径按宏文件所在目录解析(宏里写了相对的 baseDir 也以宏文件目录为基准)
macro.baseDir = path.resolve(path.dirname(path.resolve(macroFile)), macro.baseDir ?? '.');
if (opts.continueOnFail) {
    macro.assertOnFail = 'continue';
}
if (opts.headless) {
    process.env.MACRO_HEADLESS = '1';
}

const require = createRequire(import.meta.url);
const { MacroRunner } = require(distRunner);
const runner = new MacroRunner(
    opts.errorsDir ? path.resolve(opts.errorsDir) : path.join(root, 'errors'),
    opts.timeout > 0 ? opts.timeout : undefined
);
// Ctrl+C:先让引擎干净收尾(关浏览器),再退出
process.once('SIGINT', () => {
    console.error('收到中断信号,正在停止回放……');
    runner.cancel();
});

const startedAt = new Date();
const result = await runner.run(macro);
const passed = result.verdict === 'pass';
const assertions = result.assertions ?? [];

console.log('\n========== 验收报告 ==========');
console.log(`宏:${macro.name || path.basename(macroFile)}`);
if (result.cancelled) {
    console.log('回放被中断。');
} else if (!result.ok && result.error) {
    const e = result.error;
    console.log(`回放停在第 ${e.stepIndex + 1} 步(${e.stepType}):${e.message}`);
    if (e.screenshot) {
        console.log(`截图:${e.screenshot}`);
    }
}
if (assertions.length > 0) {
    const failed = assertions.filter((r) => !r.passed).length;
    console.log(`检查:共 ${assertions.length} 条,通过 ${assertions.length - failed} 条,失败 ${failed} 条`);
    for (const r of assertions) {
        const head = `${r.passed ? '  ✓' : '  ✗'} 第 ${r.stepIndex + 1} 步${r.name ? '「' + r.name + '」' : ''}`;
        console.log(`${head} 期望:${r.expected}`);
        console.log(`        实际:${r.actual}${r.session && r.session !== 'default' ? '(会话 ' + r.session + ')' : ''}`);
        if (r.screenshot) {
            console.log(`        截图:${r.screenshot}`);
        }
    }
} else {
    console.log('宏里没有检查步骤,只按「回放是否跑完」判定。');
}

if (opts.report) {
    const report = {
        macro: macro.name || path.basename(macroFile),
        macroFile: path.resolve(macroFile),
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        verdict: result.cancelled ? 'cancelled' : passed ? 'pass' : 'fail',
        ok: result.ok,
        error: result.error ?? null,
        assertions,
    };
    const out = path.resolve(opts.report);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf-8');
    console.log(`报告已写入:${out}`);
}

console.log(`验收结果:${passed ? '通过' : '失败'}`);
process.exit(passed ? 0 : 1);
