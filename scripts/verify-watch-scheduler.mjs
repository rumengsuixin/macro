// 离线自检:旁路监听的调度层(core/watch-scheduler.ts)。注入时钟,不碰浏览器、不联网。
//
// 这一层管的是「多个任务同时到点怎么办」。它出错的样子都很安静:
// 任务悄悄不再跑、两轮叠在一起跑、某个任务被别人饿死 —— 全都不报错,只是数据慢慢变得不对。
// 所以这里逐条钉死:
//   ① 先到点的先跑;同时到点按登记先后(顺序可预期,而不是看 Map 迭代运气)
//   ② 并发有上限:超出的留在队里,有轮次跑完才放行
//   ③ 绝不叠轮:同一个任务的上一轮没跑完,下一轮不会开始
//   ④ 续期从**跑完**算起(等价于原来那条 setTimeout 链的语义)
//   ⑤ 一轮抛异常不会掀掉调度,该任务照常续期
//   ⑥ remove 后不再跑;在跑的那一轮跑完也不再续期
//   ⑦ runNow 把某条提前到现在;setInterval 下一轮起生效
//   ⑧ stop 之后 pump 一个也不放
// 用法:npm run build && node scripts/verify-watch-scheduler.mjs
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WatchScheduler } = require('../dist/core/watch-scheduler.js');

let failed = false;
function check(cond, label, extra) {
    console.log(`${cond ? '✅' : '❌'} ${label}${extra ? ' —— ' + extra : ''}`);
    if (!cond) failed = true;
}

/** 可控时钟:自检里绝不真等,否则一个 60 秒间隔的用例就得跑 60 秒 */
function makeClock(start = 1_000_000) {
    let t = start;
    return {
        now: () => t,
        advance: (ms) => {
            t += ms;
        },
    };
}

/** 手动可结束的一轮:让「正在跑」这个状态可以在自检里被拿住不放 */
function deferred() {
    let resolve;
    const promise = new Promise((r) => {
        resolve = r;
    });
    return { promise, resolve };
}

const tick = () => new Promise((r) => setImmediate(r));

async function main() {
    console.log('【一】到点顺序:先到点的先跑,同时到点按登记先后');
    {
        const clock = makeClock();
        const order = [];
        const s = new WatchScheduler({ concurrency: 4, now: clock.now });
        // A 间隔 30,B 间隔 10,C 间隔 10(与 B 同时到点,但登记在后)
        s.add('A', 30_000, async () => void order.push('A'), 30_000);
        s.add('B', 10_000, async () => void order.push('B'), 10_000);
        s.add('C', 10_000, async () => void order.push('C'), 10_000);
        s.start();
        clock.advance(10_000);
        s.pump();
        await tick();
        check(order.join(',') === 'B,C', 'B、C 同时到点,按登记先后跑', '实际:' + order.join(','));
        clock.advance(20_000);
        s.pump();
        await tick();
        check(order.includes('A'), '再过 20 秒,A 也到点跑了');
        s.stop();
    }

    console.log('\n【二】并发上限:超出的排队,有轮次跑完才放行');
    {
        const clock = makeClock();
        const started = [];
        const gates = { A: deferred(), B: deferred(), C: deferred() };
        const s = new WatchScheduler({ concurrency: 2, now: clock.now });
        for (const k of ['A', 'B', 'C']) {
            s.add(
                k,
                10_000,
                async () => {
                    started.push(k);
                    await gates[k].promise;
                },
                0
            );
        }
        s.start();
        s.pump();
        await tick();
        check(started.length === 2, '三个任务同时到点,只放出去 2 个(并发上限)', '实际放出 ' + started.length);
        check(s.runningCount === 2, 'runningCount 如实反映在跑的轮次数');
        gates[started[0]].resolve();
        await tick();
        await tick();
        check(started.length === 3, '一轮跑完,队里的第三个立刻补位', '实际放出 ' + started.length);
        gates[started[1]].resolve();
        gates[started[2]].resolve();
        await tick();
        s.stop();
    }

    console.log('\n【三】绝不叠轮:上一轮没跑完,下一轮不开始');
    {
        const clock = makeClock();
        let runs = 0;
        const gate = deferred();
        const s = new WatchScheduler({ concurrency: 4, now: clock.now });
        s.add(
            'slow',
            1_000,
            async () => {
                runs++;
                await gate.promise;
            },
            0
        );
        s.start();
        s.pump();
        await tick();
        check(runs === 1, '第一轮开跑');
        // 时间推过好几个间隔,期间这一轮一直没结束
        clock.advance(10_000);
        s.pump();
        s.pump();
        await tick();
        check(runs === 1, '过了 10 个间隔仍只跑了 1 轮 —— 在跑的任务不参与排队', '实际 ' + runs + ' 轮');
        gate.resolve();
        await tick();
        await tick();
        check(runs === 1, '这一轮跑完时并没有立刻补跑积压的那几轮(不追赶、不叠轮)', '实际 ' + runs + ' 轮');

        console.log('\n【四】续期从「跑完」算起,不是从「到点」算起');
        // 这一轮在 t0 到点、拖到 t0+10000 才跑完 → 下次到点应是 t0+10000+1000
        const due = s.dueAt('slow');
        check(
            due === clock.now() + 1_000,
            '下次到点 = 跑完的时刻 + 间隔',
            '实际 ' + (due - clock.now()) + ' 毫秒后'
        );
        s.stop();
    }

    console.log('\n【五】一轮抛异常不掀掉调度,该任务照常续期');
    {
        const clock = makeClock();
        let runs = 0;
        const s = new WatchScheduler({ concurrency: 2, now: clock.now });
        s.add(
            'boom',
            5_000,
            async () => {
                runs++;
                throw new Error('这一轮故意炸');
            },
            0
        );
        s.add('ok', 5_000, async () => {}, 0);
        s.start();
        s.pump();
        await tick();
        await tick();
        check(runs === 1, '抛异常的那一轮确实跑过了');
        check(s.has('boom'), '任务没被异常带走');
        check(
            s.dueAt('boom') === clock.now() + 5_000,
            '照常续期 —— 长跑任务不该因为一轮失败就静悄悄停掉'
        );
        clock.advance(5_000);
        s.pump();
        await tick();
        await tick();
        check(runs === 2, '下一轮如期又跑了一次', '实际 ' + runs + ' 轮');
        s.stop();
    }

    console.log('\n【六】注销:之后不再跑;在跑的那一轮跑完也不再续期');
    {
        const clock = makeClock();
        let runs = 0;
        const gate = deferred();
        const s = new WatchScheduler({ concurrency: 2, now: clock.now });
        s.add(
            'x',
            1_000,
            async () => {
                runs++;
                await gate.promise;
            },
            0
        );
        s.start();
        s.pump();
        await tick();
        check(runs === 1 && s.runningCount === 1, '第一轮在跑');
        s.remove('x');
        check(!s.has('x') && s.size === 0, '注销后不在册');
        gate.resolve();
        await tick();
        await tick();
        clock.advance(60_000);
        s.pump();
        await tick();
        check(runs === 1, '注销后再也不跑 —— 那一轮跑完没有偷偷续期', '实际 ' + runs + ' 轮');
        s.stop();
    }

    console.log('\n【七】runNow 提前到现在;setInterval 下一轮起生效');
    {
        const clock = makeClock();
        const order = [];
        const s = new WatchScheduler({ concurrency: 2, now: clock.now });
        s.add('later', 60_000, async () => void order.push('later'), 60_000);
        s.start();
        s.pump();
        await tick();
        check(order.length === 0, '还没到点,不跑');
        s.runNow('later');
        s.pump();
        await tick();
        check(order.length === 1, 'runNow 之后立刻跑了一轮');
        s.setInterval('later', 2_000);
        await tick();
        check(
            s.dueAt('later') === clock.now() + 60_000,
            '改间隔不打断已经排好的这一次(上一轮跑完时按老间隔排的)'
        );
        clock.advance(60_000);
        s.pump();
        await tick();
        await tick();
        check(s.dueAt('later') === clock.now() + 2_000, '再下一轮起按新间隔');
        s.stop();
    }

    console.log('\n【八】stop 之后一个也不放');
    {
        const clock = makeClock();
        let runs = 0;
        const s = new WatchScheduler({ concurrency: 2, now: clock.now });
        s.add('a', 1_000, async () => void runs++, 0);
        s.start();
        s.stop();
        const started = s.pump();
        await tick();
        check(started === 0 && runs === 0, 'stop 之后 pump 放行 0 个');
    }

    console.log('\n────────── 结论 ──────────');
    console.log(failed ? '❌ 有断言未通过,见上。' : '✅ 调度层成立:顺序可预期、并发有上限、绝不叠轮。');
    process.exit(failed ? 1 : 0);
}

main().catch((err) => {
    console.error('自检自身出错:', err);
    process.exit(1);
});
