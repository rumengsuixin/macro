// 自检:验收类步骤 hover / drag / assert / session 与回放总结果(verdict / assertions)。
// 靶子是本地陪练页 scripts/acceptance-demo-server.mjs(随机端口),示例宏 examples/demo-acceptance.json /
// demo-two-sessions.json 里的 127.0.0.1:8894 会被替换成实际端口。
// 用法:npm run build && node scripts/verify-acceptance-steps.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startAcceptanceDemoServer } from './acceptance-demo-server.mjs';

process.env.MACRO_HEADLESS = '1';
const require = createRequire(import.meta.url);
const { MacroRunner } = require('../dist/core/macro-runner.js');
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-acceptance-'));
const errDir = path.join(tmp, 'errors');
const server = await startAcceptanceDemoServer(0);
const host = `127.0.0.1:${server.port}`;

let failures = 0;
function check(cond, label) {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.log(`  ✗ ${label}`);
    }
}

function loadExample(name) {
    const raw = fs.readFileSync(path.join(root, 'examples', name), 'utf-8');
    const macro = JSON.parse(raw.replaceAll('127.0.0.1:8894', host));
    macro.baseDir = path.join(root, 'examples'); // 上传步骤的相对路径按宏文件所在目录(同 run-macro.mjs)
    return macro;
}

async function run(macro, session) {
    const runner = new MacroRunner(errDir, 20000, undefined, session);
    return runner.run(macro);
}

const board = `http://${host}/`;

try {
    console.log('① 示例宏:悬停出菜单 → 点菜单项 → 拖动 → 检查文字和个数');
    {
        const r = await run(loadExample('demo-acceptance.json'));
        check(r.ok === true && r.verdict === 'pass', `回放通过(ok=${r.ok},verdict=${r.verdict})`);
        check(r.assertions.length === 12 && r.assertions.every((a) => a.passed), `12 条检查全部通过(实际 ${r.assertions.length} 条)`);
        const sel = r.assertions.find((a) => a.name === '框出 200x100 的范围');
        check(sel && /移动 25 次/.test(sel.actual), `坐标拖动分 25 步移动(${sel?.actual})`);
    }

    console.log('② 检查失败 · 停下回放(缺省):报告第几步、期望、实际,并截图');
    {
        const r = await run({
            name: '失败即停',
            version: 1,
            steps: [
                { type: 'goto', url: board },
                { type: 'assert', name: '故意写错', check: 'textEquals', selector: '[data-test="title"]', value: '别的标题', timeout: 800 },
                { type: 'assert', check: 'exists', selector: '[data-test="title"]' },
            ],
        });
        check(r.ok === false && r.verdict === 'fail', `判失败(ok=${r.ok},verdict=${r.verdict})`);
        check(r.error?.stepIndex === 1 && r.error?.stepType === 'assert', `错误指向第 2 步 assert(${r.error?.stepIndex},${r.error?.stepType})`);
        check(/期望.*别的标题/.test(r.error?.message) && /实际文字「验收陪练 · 看板」/.test(r.error?.message), `报错写清期望与实际:${r.error?.message}`);
        check(!!r.error?.screenshot && fs.existsSync(r.error.screenshot) && path.basename(r.error.screenshot).startsWith('assert-fail-'), `截图已存到 errors/(${r.error?.screenshot})`);
        check(r.assertions.length === 1, `失败后不再执行后面的检查(记录 ${r.assertions.length} 条)`);
        const a = r.assertions[0];
        check(a.elapsedMs >= 700, `超时内反复检查到时才判失败(用时 ${a.elapsedMs} 毫秒)`);
    }

    console.log('③ 检查失败 · 记录失败继续跑(宏级 assertOnFail=continue)');
    {
        const r = await run({
            name: '失败继续',
            version: 1,
            assertOnFail: 'continue',
            steps: [
                { type: 'goto', url: board },
                { type: 'assert', check: 'count', selector: '[data-test="card"]', count: 3, timeout: 300 },
                { type: 'assert', check: 'urlContains', value: '/不存在的路径', timeout: 300 },
                { type: 'assert', check: 'notExists', selector: '[data-test="card"]' },
            ],
        });
        check(r.ok === true && r.verdict === 'fail', `跑完但总结果为失败(ok=${r.ok},verdict=${r.verdict})`);
        const passed = r.assertions.map((a) => a.passed);
        check(JSON.stringify(passed) === '[false,false,true]', `三条结果依次为 失败/失败/通过(${JSON.stringify(passed)})`);
        check(r.assertions[0].actual === '有 0 个', `个数检查报告实际个数(${r.assertions[0].actual})`);
        check(r.assertions.filter((a) => !a.passed).every((a) => a.screenshot && fs.existsSync(a.screenshot)), '每条失败都有截图');
    }

    console.log('④ 单步 onFail 优先于宏级设置;配置写错立刻判失败不空等');
    {
        const r = await run({
            name: '单步优先',
            version: 1,
            assertOnFail: 'stop',
            steps: [
                { type: 'goto', url: board },
                { type: 'assert', check: 'textEquals', value: 'x', onFail: 'continue', timeout: 10000 },
                { type: 'assert', check: 'textMatches', selector: 'h2', value: '([', onFail: 'continue', timeout: 10000 },
                { type: 'assert', check: 'textEquals', selector: '[data-test="title"]', value: '  验收陪练 · 看板\n' },
            ],
        });
        check(r.ok === true && r.verdict === 'fail', `单步 continue 生效(ok=${r.ok},verdict=${r.verdict})`);
        check(/缺少元素选择器/.test(r.assertions[0].actual) && r.assertions[0].elapsedMs < 3000, `缺选择器立刻报配置错误(${r.assertions[0].actual},${r.assertions[0].elapsedMs} 毫秒)`);
        check(/正则写法有误/.test(r.assertions[1].actual), `正则写错报配置错误(${r.assertions[1].actual})`);
        check(r.assertions[2].passed, '期望值首尾空白被忽略,中文正常比较');
    }

    console.log('⑤ 悬停不留停顿时,检查靠超时内轮询等到菜单出现(菜单 300 毫秒后才显示)');
    {
        const r = await run({
            name: '轮询',
            version: 1,
            steps: [
                { type: 'goto', url: board },
                { type: 'hover', selector: '[data-test="more-btn"]', duration: 0 },
                { type: 'assert', check: 'exists', selector: '[data-test="more-menu"]', timeout: 3000 },
                { type: 'assert', check: 'exists', selector: '[data-test="more-menu"]', visibleOnly: false },
            ],
        });
        check(r.verdict === 'pass', `通过(${r.assertions.map((a) => a.actual).join(' / ')})`);
    }

    console.log('⑥ 两个账号轮流操作,互不清掉对方登录(临时 context)');
    {
        server.reset();
        const r = await run(loadExample('demo-two-sessions.json'));
        check(r.verdict === 'pass', `通过(${r.assertions.filter((a) => !a.passed).map((a) => a.message).join(';') || '全部通过'})`);
        check(r.assertions.some((a) => a.session === 'bob') && r.assertions.some((a) => a.session === 'default'), '检查结果标明在哪个会话');
    }

    console.log('⑦ 两个账号轮流操作(持久化目录模式:额外会话另起浏览器)');
    {
        server.reset();
        const r = await run(loadExample('demo-two-sessions.json'), { userDataDir: path.join(tmp, 'profile') });
        check(r.verdict === 'pass', `通过(${r.assertions.filter((a) => !a.passed).map((a) => a.message).join(';') || '全部通过'})`);
    }

    console.log('⑧ 旧宏(无检查步骤)照常跑,总结果为通过、检查列表为空');
    {
        const r = await run({
            name: '旧宏',
            version: 1,
            steps: [
                { type: 'goto', url: board },
                { type: 'waitForSelector', selector: '[data-test="more-btn"]' },
                { type: 'click', selector: '[data-test="more-btn"]' },
            ],
        });
        check(r.ok === true && r.verdict === 'pass' && r.assertions.length === 0, `ok=${r.ok},verdict=${r.verdict},检查 ${r.assertions.length} 条`);
    }
} finally {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? '\n全部通过。' : `\n有 ${failures} 项未通过。`);
process.exit(failures === 0 ? 0 : 1);
