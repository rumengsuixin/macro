// 自检:MCP 服务端到端主流程(官方客户端以 stdio 启动 dist/mcp/server.js,无头)。
// 被测网页是 scripts/acceptance-demo-server.mjs(随机端口)。流程:
//   validate → run(宏里带 pause)→ wait 到暂停 → inspect(截图 / 骨架 / query)→ try_step → resume
//   → wait 到结束 → result(含一条故意失败的检查和截图)
// 用法:npm run build && node scripts/verify-mcp-e2e.mjs
import fs from 'node:fs';
import path from 'node:path';
import { startAcceptanceDemoServer } from './acceptance-demo-server.mjs';
import { makeChecker, makeTmp, startMcp } from './mcp-test-util.mjs';

const { check, state } = makeChecker();
const tmp = makeTmp('verify-mcp-e2e-');
const out = path.join(tmp, 'out');
fs.writeFileSync(path.join(tmp, 'fixture.txt'), 'hello mcp');
const demo = await startAcceptanceDemoServer(0);

const macro = {
    name: 'MCP 端到端',
    version: 1,
    assertOnFail: 'stop',
    steps: [
        { type: 'goto', url: '{{board}}/' },
        { type: 'assert', check: 'textEquals', selector: '[data-test=title]', value: '验收陪练 · 看板', name: '标题' },
        { type: 'pause', reason: '请 agent 接手看一眼', timeout: 120000 },
        { type: 'hover', selector: '[data-test=more-btn]' },
        { type: 'click', selector: '[data-test=menu-add]' },
        { type: 'assert', check: 'count', selector: '[data-test=card]', count: 2, name: '两张卡片' },
        { type: 'assert', check: 'textEquals', selector: '[data-test=title]', value: '故意写错的标题', name: '故意失败', onFail: 'continue' },
        { type: 'upload', selector: '[data-test=file-input]', files: ['fixture.txt'] },
        { type: 'assert', check: 'textEquals', selector: '[data-test=file-name]', value: 'fixture.txt', name: '文件名' },
    ],
};
fs.writeFileSync(path.join(tmp, 'e2e.json'), JSON.stringify(macro, null, 2));

const mcp = await startMcp(['--allowed-root', tmp, '--output-dir', out, '--headless', '--browser', 'chromium']);
const { call } = mcp;

try {
    console.log('① 工具清单与 schema');
    {
        const tools = (await mcp.client.listTools()).tools.map((t) => t.name).sort();
        const want = [
            'macro_cancel', 'macro_inspect', 'macro_result', 'macro_resume', 'macro_run', 'macro_runs',
            'macro_schema', 'macro_status', 'macro_try_step', 'macro_validate', 'macro_wait',
        ];
        check(JSON.stringify(tools) === JSON.stringify(want), `11 个工具(${tools.join(',')})`);
        const s = await call('macro_schema');
        check(!s.isError && s.json.steps.length === 15, 'macro_schema 返回 15 种步骤');
    }

    console.log('② validate');
    {
        const bad = await call('macro_validate', { file: 'e2e.json' });
        check(!bad.isError && bad.json.ok === false, '不给 vars 时不通过');
        check(bad.json.errors.some((e) => e.step === 1 && e.message.includes('{{board}}')), '报出第 1 步占位没替换');
        const good = await call('macro_validate', { file: 'e2e.json', vars: { board: demo.url } });
        check(good.json.ok === true && good.json.errors.length === 0, `给了 vars 通过(${JSON.stringify(good.json.errors)})`);
        const outside = await call('macro_validate', { file: path.join(tmp, '..', 'x.json') });
        check(outside.isError && outside.text.includes('不在允许的目录内'), `超出允许目录报中文错误(${outside.text})`);
        const rejected = await call('macro_run', { file: 'e2e.json' });
        check(rejected.isError && rejected.text.includes('没有开始运行') && rejected.text.includes('第 1 步'), 'run 前检查不过直接拒绝');
    }

    console.log('③ run → wait 到暂停');
    const run = await call('macro_run', { file: 'e2e.json', vars: { board: demo.url }, label: '主流程' });
    check(!run.isError && typeof run.json.runId === 'string', `立即返回 runId(${run.json?.runId})`);
    const runId = run.json.runId;
    {
        const notPaused = await call('macro_inspect', { runId, action: 'query', selector: 'body' });
        // 刚开跑时多半还没到暂停:应该报错;万一已经暂停了也不算错
        check(notPaused.isError ? notPaused.text.includes('已暂停') : true, '没暂停时 inspect 报错');
        const w = await call('macro_wait', { runId, until: 'paused', timeoutMs: 60000 });
        check(w.json.reached === true && w.json.status === 'paused', `等到暂停(${w.json.status})`);
        check(w.json.pause?.step === 3 && w.json.pause?.reason === '请 agent 接手看一眼', `暂停在第 3 步并带原因(${JSON.stringify(w.json.pause)})`);
        check(w.json.step?.index === 3 && w.json.step?.type === 'pause', '当前步骤是第 3 步 pause');
        check(w.json.asserts.passed === 1 && w.json.asserts.failed === 0, '到目前为止检查通过 1 条');
        const st = await call('macro_status', { runId });
        check(st.json.statusText === '已暂停' && st.json.label === '主流程', 'macro_status 给出中文状态和 label');
    }

    console.log('④ inspect');
    {
        const shot = await call('macro_inspect', { runId, action: 'screenshot' });
        check(!shot.isError && shot.images.length === 1 && shot.images[0].mimeType === 'image/png', `整页截图返回图片(${shot.isError ? shot.text : ''})`);
        check(fs.existsSync(shot.json.file), '截图同时存盘');
        const el = await call('macro_inspect', { runId, action: 'screenshot', selector: '[data-test=more-btn]' });
        check(!el.isError && el.images.length === 1, '元素截图');
        const snap = await call('macro_inspect', { runId, action: 'snapshot' });
        check(!snap.isError && snap.text.includes('[data-test=more-btn]') && snap.text.includes('更多'), '骨架里有「更多」按钮及 data-test');
        check(snap.text.includes('隐藏元素'), `看不见的元素(隐藏的 file input / 菜单)只记数量`);
        const deep = await call('macro_inspect', { runId, action: 'snapshot', depth: 1 });
        check(deep.text.includes('▸ 下面还有'), 'depth=1 时折叠并标明数量');
        const sub = await call('macro_inspect', { runId, action: 'snapshot', selector: '.cols' });
        check(sub.text.includes('[data-test=col-todo]') && !sub.text.includes('more-btn'), '传 selector 只展开那一块');
        const aria = await call('macro_inspect', { runId, action: 'snapshot', mode: 'aria' });
        check(!aria.isError && aria.text.includes('button "更多'), `aria 无障碍树(${aria.text.slice(0, 80)})`);
        if (process.env.SHOW_SNAPSHOT === '1') {
            console.log(`---- dom 骨架 ----\n${snap.text}\n---- aria ----\n${aria.text}\n----`);
        }
        const q = await call('macro_inspect', { runId, action: 'query', selector: '[data-test=title]', attrs: ['data-test'] });
        check(q.json.count === 1 && q.json.items[0].text === '验收陪练 · 看板' && q.json.items[0].visible, 'query 返回个数、文字、可见性');
        check(q.json.items[0].attrs['data-test'] === 'title', 'query 返回指定属性');
        const none = await call('macro_inspect', { runId, action: 'query', selector: '.nothing-here' });
        check(none.json.count === 0, 'query 没匹配到返回 0');
        const noSel = await call('macro_inspect', { runId, action: 'query' });
        check(noSel.isError && noSel.text.includes('selector'), 'query 不给 selector 报错');
        const badSession = await call('macro_inspect', { runId, action: 'query', selector: 'body', session: 'nobody' });
        check(badSession.isError && badSession.text.includes('不存在') && badSession.text.includes('default'), '会话不存在报错并列出现有会话');
    }

    console.log('⑤ try_step');
    {
        const h = await call('macro_try_step', { runId, step: { type: 'hover', selector: '[data-test=more-btn]' } });
        check(!h.isError && h.json.ok === true, '悬停成功');
        const c = await call('macro_try_step', { runId, step: { type: 'click', selector: '[data-test=menu-add]' } });
        check(c.json.ok === true && c.json.url.startsWith(demo.url), '点菜单项成功,返回网址');
        const a = await call('macro_try_step', {
            runId,
            step: { type: 'assert', check: 'textEquals', selector: '[data-test=status]', value: '已添加 任务 1' },
        });
        check(a.json.ok === true && a.json.assert.passed === true, '检查通过');
        const af = await call('macro_try_step', {
            runId,
            step: { type: 'assert', check: 'textEquals', selector: '[data-test=status]', value: '不对', timeout: 500 },
        });
        check(af.json.ok === false && af.json.assert.passed === false && af.json.assert.actual.includes('已添加'), '检查失败返回期望 / 实际');
        const miss = await call('macro_try_step', { runId, step: { type: 'click', selector: '#no-such', } });
        check(miss.json.ok === false && typeof miss.json.error === 'string', `点不存在的元素:ok=false 带错误(${miss.json.error})`);
        const p = await call('macro_try_step', { runId, step: { type: 'pause' } });
        check(p.isError && p.text.includes('不支持'), 'pause 步骤被拒绝');
        const bad = await call('macro_try_step', { runId, step: { type: 'click' } });
        check(bad.isError && bad.text.includes('selector'), '缺字段被拒绝');
        const up = await call('macro_try_step', { runId, step: { type: 'upload', selector: '#x', files: ['../../etc/passwd'] } });
        check(up.isError && up.text.includes('不在允许的目录内'), '上传路径受允许目录限制');
        const st = await call('macro_status', { runId });
        check(st.json.asserts.passed === 1 && st.json.asserts.failed === 0, 'try_step 不计入本次运行的检查');
    }

    console.log('⑥ resume → wait 到结束');
    {
        const r = await call('macro_resume', { runId });
        check(!r.isError && r.json.status === 'running', '继续后变成运行中');
        const again = await call('macro_resume', { runId });
        check(again.isError && again.text.includes('只有「已暂停」才能继续'), '没暂停时 resume 报错');
        const w = await call('macro_wait', { runId, until: 'finished', timeoutMs: 60000 });
        check(w.json.reached === true && w.json.status === 'finished', `等到结束(${w.json.status})`);
        check(w.json.verdict === 'fail', '有一条故意失败 → 结论失败');
    }

    console.log('⑦ result');
    {
        const r = await call('macro_result', { runId, includeImages: true });
        const j = r.json;
        check(!r.isError && j.verdict === 'fail' && j.verdictText === '失败', '结论失败');
        check(j.error === null, '没有出错的步骤(失败来自检查,onFail=continue 跑完了)');
        check(j.summary.total === 4 && j.summary.passed === 3 && j.summary.failed === 1, `4 条检查 3 过 1 失败(${JSON.stringify(j.summary)})`);
        const f = j.assertions.find((x) => x.name === '故意失败');
        check(f && f.step === 7 && !f.passed && f.expected.includes('故意写错的标题') && f.actual.includes('验收陪练'), '失败那条带第几步、期望、实际');
        check(f && f.screenshot && fs.existsSync(f.screenshot), '失败那条有截图');
        check(j.assertions.find((x) => x.name === '文件名')?.passed === true, '上传步骤成功(文件名检查通过)');
        check(r.images.length === 1, `includeImages 附上 1 张失败截图(${r.images.length})`);
        check(j.logTail.length > 0 && j.logTail.length <= 200 && j.logTail.some((l) => l.includes('开始回放宏')), '日志最后 200 行里有引擎日志');
        check(fs.existsSync(j.resultFile) && fs.existsSync(j.logFile), '结果 JSON 和完整日志都存盘');
        check(j.startedAt && j.finishedAt && j.durationMs > 0, '有开始 / 结束时间');
        const runs = await call('macro_runs', {});
        check(runs.json[0]?.runId === runId && runs.json[0].verdict === 'fail', 'macro_runs 列出这次运行');
        const unknown = await call('macro_status', { runId: 'no-such-run' });
        check(unknown.isError && unknown.text.includes('不存在'), 'runId 不存在报错');
    }
} catch (e) {
    state.failures += 1;
    console.log(`  ✗ 异常:${e.stack}`);
    console.log(mcp.stderr().slice(-3000));
} finally {
    await mcp.close();
    await demo.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(state.failures === 0 ? '\n全部通过。' : `\n失败 ${state.failures} 项。`);
process.exit(state.failures === 0 ? 0 : 1);
