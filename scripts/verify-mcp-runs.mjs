// 自检:MCP 服务的运行管理边界(无头,被测网页 scripts/acceptance-demo-server.mjs):
//   ① cancel(运行中 / 已暂停 / 排队中 / 已结束)
//   ② pauseMode=fail:遇到 pause 这一步直接失败
//   ③ 两个宏排队:第二个先排队、第一个结束后才开跑;暂停的占名额
//   ④ stdout 纯净:直接起子进程读原始 stdout,逐行必须是合法 JSON-RPC;引擎日志在 stderr
//   ⑤ 客户端断开:正在跑的标「已中断」;服务被强杀:浏览器跟着退出,重启后残留运行标「已中断」并仍能查
// 用法:npm run build && node scripts/verify-mcp-runs.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startAcceptanceDemoServer } from './acceptance-demo-server.mjs';
import { browserPids, makeChecker, makeTmp, serverJs, root, sleep, startMcp } from './mcp-test-util.mjs';

const { check, state } = makeChecker();
const tmp = makeTmp('verify-mcp-runs-');
const demo = await startAcceptanceDemoServer(0);
const baseArgs = (out) => ['--allowed-root', tmp, '--output-dir', out, '--headless', '--browser', 'chromium'];

const pauseMacro = (label) => ({
    name: `暂停宏 ${label}`,
    version: 1,
    steps: [
        { type: 'goto', url: `${demo.url}/` },
        { type: 'pause', reason: `等待 ${label}` },
        { type: 'assert', check: 'exists', selector: '[data-test=title]', name: '标题在' },
    ],
});
const quickMacro = {
    name: '快宏',
    version: 1,
    steps: [
        { type: 'goto', url: `${demo.url}/` },
        { type: 'assert', check: 'exists', selector: '[data-test=title]', name: '标题在' },
    ],
};

try {
    {
        const mcp = await startMcp(baseArgs(path.join(tmp, 'out1')));
        const { call } = mcp;
        try {
            console.log('① cancel');
            const a = (await call('macro_run', { macro: pauseMacro('A') })).json.runId;
            const b = (await call('macro_run', { macro: quickMacro, label: '排队被取消' })).json.runId;
            await call('macro_wait', { runId: a, until: 'paused', timeoutMs: 60000 });
            const bs = await call('macro_status', { runId: b });
            check(bs.json.status === 'queued' && bs.json.queuePosition === 1, `第二个在排队,位次 1(${bs.json.status})`);
            check(JSON.stringify(bs.json.waitingFor) === JSON.stringify([a]), '排队的运行指出在等哪个 runId(暂停的占名额)');
            const cb = await call('macro_cancel', { runId: b });
            check(cb.json.status === 'cancelled', '排队中的直接取消');
            const pidsBefore = await browserPids();
            const ca = await call('macro_cancel', { runId: a });
            check(ca.json.status === 'cancelled' && ca.json.verdict === 'cancelled', `已暂停的取消后为已取消(${ca.json.status})`);
            const ra = await call('macro_result', { runId: a });
            check(ra.json.verdict === 'cancelled' && ra.json.verdictText === '取消', '结果结论为取消');
            const again = await call('macro_cancel', { runId: a });
            check(again.isError && again.text.includes('不需要取消'), '已结束的再取消报错');
            await sleep(1500);
            const pidsAfter = await browserPids();
            check([...pidsBefore].every((p) => !pidsAfter.has(p)) || pidsBefore.size === 0, '取消后这次的浏览器已关掉');

            const c = (await call('macro_run', { macro: { ...quickMacro, steps: [...quickMacro.steps, { type: 'waitForSelector', selector: '#never', timeout: 60000 }] } })).json.runId;
            await call('macro_wait', { runId: c, until: 'any', timeoutMs: 5000 });
            await sleep(2500);
            const cc = await call('macro_cancel', { runId: c });
            check(cc.json.status === 'cancelled', '运行中(卡在等待)的也能取消');

            console.log('② pauseMode=fail');
            const f = (await call('macro_run', { macro: pauseMacro('F'), pauseMode: 'fail' })).json.runId;
            const wf = await call('macro_wait', { runId: f, until: 'paused', timeoutMs: 60000 });
            check(wf.json.reached === false && wf.json.status === 'finished', `不会停在暂停,直接结束(${wf.json.status})`);
            const rf = await call('macro_result', { runId: f });
            check(rf.json.verdict === 'fail' && rf.json.error?.step === 2 && rf.json.error.type === 'pause', '结论失败,出错在第 2 步 pause');
            check(rf.json.error?.message.includes('无人值守'), `错误信息说明原因(${rf.json.error?.message})`);

            console.log('③ 两个宏排队');
            const q1 = (await call('macro_run', { macro: pauseMacro('Q1') })).json.runId;
            const q2run = await call('macro_run', { macro: quickMacro });
            const q2 = q2run.json.runId;
            check(q2run.json.status === 'queued' && q2run.json.queuePosition === 1, '第二个返回时就是排队');
            await call('macro_wait', { runId: q1, until: 'paused', timeoutMs: 60000 });
            await sleep(500);
            check((await call('macro_status', { runId: q2 })).json.status === 'queued', '第一个暂停期间第二个仍在排队');
            await call('macro_resume', { runId: q1 });
            const w1 = await call('macro_wait', { runId: q1, until: 'finished', timeoutMs: 60000 });
            const w2 = await call('macro_wait', { runId: q2, until: 'finished', timeoutMs: 60000 });
            check(w1.json.verdict === 'pass' && w2.json.verdict === 'pass', '两个都通过');
            check(Date.parse(w2.json.startedAt) >= Date.parse(w1.json.finishedAt), '第二个在第一个结束后才开跑');
            const list = (await call('macro_runs', { limit: 3 })).json;
            check(list.length === 3 && list[0].runId === q2, `macro_runs 按时间倒序、limit 生效(${list.map((x) => x.runId).join(',')})`);
        } finally {
            await mcp.close();
        }
    }

    console.log('④ stdout 只有协议消息');
    {
        const out = path.join(tmp, 'out-raw');
        const child = spawn(process.execPath, [serverJs, ...baseArgs(out)], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => (stdout += d.toString()));
        child.stderr.on('data', (d) => (stderr += d.toString()));
        const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
        const waitFor = async (id, ms = 90000) => {
            const end = Date.now() + ms;
            while (Date.now() < end) {
                for (const l of stdout.split('\n')) {
                    try {
                        const m = JSON.parse(l);
                        if (m.id === id) return m;
                    } catch {
                        /* 半行 */
                    }
                }
                await sleep(100);
            }
            return null;
        };
        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } });
        await waitFor(1);
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'macro_run', arguments: { macro: quickMacro } } });
        const r2 = await waitFor(2);
        const runId = JSON.parse(r2.result.content[0].text).runId;
        send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'macro_wait', arguments: { runId, until: 'finished', timeoutMs: 60000 } } });
        const r3 = await waitFor(3);
        check(r3 && JSON.parse(r3.result.content[0].text).verdict === 'pass', '原始协议下跑完一个宏');
        child.stdin.end();
        await new Promise((r) => child.once('close', r));
        const lines = stdout.split('\n').filter((l) => l.trim() !== '');
        const bad = lines.filter((l) => {
            try {
                return JSON.parse(l).jsonrpc !== '2.0';
            } catch {
                return true;
            }
        });
        check(lines.length >= 3 && bad.length === 0, `stdout 共 ${lines.length} 行,全部是 JSON-RPC(异常 ${bad.length} 行${bad.length ? ':' + bad[0].slice(0, 80) : ''})`);
        check(stderr.includes('开始回放宏') && stderr.includes('回放浏览器内核'), '引擎日志都在 stderr');
        check(child.exitCode === 0, `客户端断开后服务正常退出(退出码 ${child.exitCode})`);
    }

    console.log('⑤ 断开 / 强杀 / 重启');
    {
        const out = path.join(tmp, 'out-kill');
        // 客户端断开:服务收尾,把暂停中的运行标为已中断
        const m1 = await startMcp(baseArgs(out));
        const g = (await m1.call('macro_run', { macro: pauseMacro('G') })).json.runId;
        await m1.call('macro_wait', { runId: g, until: 'paused', timeoutMs: 60000 });
        await m1.close();
        const gs = JSON.parse(fs.readFileSync(path.join(out, 'runs', g, 'status.json'), 'utf-8'));
        check(gs.status === 'interrupted', `客户端断开后,暂停中的运行标为已中断(${gs.status})`);

        // 强杀:Node 来不及收尾,靠 Playwright 管道断开让浏览器自己退出
        const before = await browserPids();
        const m2 = await startMcp(baseArgs(out));
        const k = (await m2.call('macro_run', { macro: pauseMacro('K') })).json.runId;
        await m2.call('macro_wait', { runId: k, until: 'paused', timeoutMs: 60000 });
        const mine = [...(await browserPids())].filter((p) => !before.has(p));
        check(mine.length > 0, `找到这次起的浏览器进程(${mine.length} 个)`);
        process.kill(m2.transport.pid, 'SIGKILL');
        let alive = mine;
        for (let i = 0; i < 30 && alive.length > 0; i += 1) {
            await sleep(500);
            const now = await browserPids();
            alive = mine.filter((p) => now.has(p));
        }
        check(alive.length === 0, `服务被强杀后浏览器跟着退出(残留 ${alive.length} 个)`);
        await m2.close().catch(() => undefined);
        const ks = JSON.parse(fs.readFileSync(path.join(out, 'runs', k, 'status.json'), 'utf-8'));
        check(ks.status === 'paused', '强杀后盘上状态还停在已暂停(没机会收尾)');

        // 重启:残留的标为已中断,旧 runId 仍能查
        const m3 = await startMcp(baseArgs(out));
        try {
            const st = await m3.call('macro_status', { runId: k });
            check(st.json.status === 'interrupted' && st.json.verdict === 'interrupted', `重启后残留运行为已中断(${st.json.status})`);
            const rk = await m3.call('macro_result', { runId: k });
            check(rk.json.verdict === 'interrupted' && rk.json.logTail.some((l) => l.includes('人工介入暂停')), '重启后能取到中断结果和当时的日志');
            const rg = await m3.call('macro_result', { runId: g });
            check(rg.json.verdict === 'interrupted', '断开那次的结果也能取到');
            const list = (await m3.call('macro_runs', {})).json.map((x) => x.runId);
            check(list.includes(k) && list.includes(g), 'macro_runs 列出重启前的运行');
            const rs = await m3.call('macro_resume', { runId: k });
            check(rs.isError && rs.text.includes('不存在'), '重启前的运行不能继续,报错说明');
            check(m3.stderr().includes('已标为「已中断」'), '启动时在 stderr 提示有残留运行');
        } finally {
            await m3.close();
        }
    }
} catch (e) {
    state.failures += 1;
    console.log(`  ✗ 异常:${e.stack}`);
} finally {
    await demo.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(state.failures === 0 ? '\n全部通过。' : `\n失败 ${state.failures} 项。`);
process.exit(state.failures === 0 ? 0 : 1);
