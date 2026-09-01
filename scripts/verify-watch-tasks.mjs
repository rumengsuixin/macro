// 离线自检:旁路监听「多任务」这一步的三件事 —— 任务表存储、连接复用的判据、回放避开监听窗口。
// 不联网、不启浏览器(真机多窗口那部分归 verify-watch-multi / verify-watch-live)。
//
// 覆盖:
//   ① 任务表落盘:首次生成空表 / 往返一致 / 坏 JSON 不阻断面板(回退空表)
//   ② 归一是「脏值收敛到安全的一侧」而不是抛错:间隔、刷新方式、接入方式、缺 id、非对象条目
//   ③ allowRecycle 缺省按 refresh 推:每轮刷新的自动可回收,不刷新的落在**不回收**这一侧
//   ④ id 撞车后来者胜;改一条任务不让它在列表里乱跳位置
//   ⑤ 任务目录名消毒:路径穿越写法只会变成**单层**目录名,逃不出 watch/
//   ⑥ 连接复用的判据 hostKeyOf:同一台浏览器同键(只连一次)、换环境即换键
//   ⑦ 自家窗口登记处:登记/注销/查询,以及回放确实在**挑目标页之前**把它们摘出去
// 用法:npm run build && node scripts/verify-watch-tasks.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const store = require('../dist/storage/watch-task-store.js');
const { hostKeyOf } = require('../dist/core/watch-manager.js');
const registry = require('../dist/core/watch-registry.js');

let failed = false;
function check(cond, label, extra) {
    console.log(`${cond ? '✅' : '❌'} ${label}${extra ? ' —— ' + extra : ''}`);
    if (!cond) failed = true;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-tasks-'));
const file = path.join(tmp, 'watch-tasks.json');
const EXTRACT = { mode: 'single', fields: [{ name: '标题', selector: 'h1', type: 'text' }] };

console.log('【一】落盘与往返');
{
    const first = store.loadWatchTasks(file);
    check(fs.existsSync(file), '文件不存在时自动生成了一份');
    check(Array.isArray(first.tasks) && first.tasks.length === 0, '首次是一张空表(不预置示例任务 —— 那会在用户浏览器里真跑起来)');

    const t = {
        id: '订单页',
        name: '订单页',
        url: 'https://example.com/orders',
        intervalSec: 30,
        refresh: 'reload',
        allowRecycle: true,
        rowKey: '订单号',
        downloadPattern: '*export*',
        extract: EXTRACT,
        provider: 'adspower-attach',
        profileId: 'k123',
        endpoint: '',
        enabled: true,
    };
    store.saveWatchTasks(file, store.upsertWatchTask(first, t));
    const back = store.loadWatchTasks(file);
    check(back.tasks.length === 1, '写回后读得到那一条');
    check(
        JSON.stringify(back.tasks[0]) === JSON.stringify(t),
        '往返一字不差(字段没在归一里被悄悄改掉)',
        JSON.stringify(back.tasks[0])
    );

    fs.writeFileSync(file, '{ 这不是 JSON', 'utf-8');
    const broken = store.loadWatchTasks(file);
    check(
        Array.isArray(broken.tasks) && broken.tasks.length === 0,
        '手改坏的配置只回退成空表,不抛错 —— 面板照样起得来'
    );
}

console.log('\n【二】归一:脏值收敛到安全的一侧,不抛错');
{
    const raw = {
        tasks: [
            null,
            'x',
            { url: 'https://a.example', intervalSec: 'abc', refresh: '天天刷', provider: '木马提供方' },
            { id: '  ', intervalSec: -5 },
        ],
    };
    const n = store.normalizeWatchTasks(raw);
    check(n.tasks.length === 2, '不是对象的条目被丢掉,剩下两条', '实际 ' + n.tasks.length + ' 条');
    const [a, b] = n.tasks;
    check(a.id === 'task-3' && b.id === 'task-4', '缺 id 的按序号补,而不是整条丢掉(手写配置最容易漏的就是它)');
    check(a.intervalSec === 60 && b.intervalSec === 60, '间隔是脏值/负数时回落到 60 秒');
    check(a.refresh === 'reload', '刷新方式不在白名单时回落到 reload');
    check(a.provider === 'adspower-attach', '接入方式不在白名单时回落到接管型 —— 绝不会变成「替用户启动浏览器」');
    check(a.extract === null, '没配采集规则时是 null(主进程据此拒绝启动并说清原因)');
}

console.log('\n【三】allowRecycle 缺省按 refresh 推');
{
    const n = store.normalizeWatchTasks({
        tasks: [
            { id: 'r', refresh: 'reload' },
            { id: 'n', refresh: 'none' },
            { id: 'n2', refresh: 'none', allowRecycle: true },
        ],
    });
    const by = Object.fromEntries(n.tasks.map((t) => [t.id, t]));
    check(by.r.allowRecycle === true, '每轮刷新的任务:回收零损失,自动可回收');
    check(
        by.n.allowRecycle === false,
        '不刷新的任务:缺省落在**不回收**这一侧 —— 页面状态能不能只凭网址重建只有本人知道,猜错就是静默丢数据'
    );
    check(by.n2.allowRecycle === true, '本人明确勾了就听他的');
}

console.log('\n【四】id 撞车与顺序');
{
    const cfg = store.normalizeWatchTasks({
        tasks: [
            { id: 'A', url: 'https://a' },
            { id: 'B', url: 'https://b' },
            { id: 'A', url: 'https://a2' },
        ],
    });
    check(cfg.tasks.length === 2, '同 id 只留一条 —— 两条同 id 会抢同一个输出目录和同一个窗口池槽位');
    check(cfg.tasks.find((t) => t.id === 'A').url === 'https://a2', '后来者胜');

    const next = store.upsertWatchTask(cfg, { id: 'A', url: 'https://a3', name: 'A' });
    check(
        next.tasks.map((t) => t.id).join(',') === 'A,B',
        '改一条任务时它在列表里的位置不乱跳',
        next.tasks.map((t) => t.id).join(',')
    );
    check(next.tasks[0].url === 'https://a3', '改的内容确实写进去了');
    check(store.removeWatchTask(next, 'A').tasks.map((t) => t.id).join(',') === 'B', '删得掉');
}

console.log('\n【五】任务目录名消毒:逃不出 watch/');
{
    const base = path.join(tmp, 'watch');
    const evil = store.taskOutDir(base, '../../windows/system32');
    check(
        path.dirname(evil) === base,
        '路径穿越写法只落成 watch/ 下的**单层**目录',
        evil
    );
    check(
        !/[\/]/.test(store.safeTaskDirName('///')),
        '整串都是分隔符时也只剩一个单层名字,里面一个分隔符都不留',
        store.safeTaskDirName('///')
    );
    check(
        store.safeTaskDirName('  ') === '未命名任务' && store.safeTaskDirName('..') === '未命名任务',
        '空名字、纯上级目录写法都落到可辨认的兜底名,而不是落到 watch/ 根上'
    );
    check(store.safeTaskDirName('1epin 订单') === '1epin 订单', '正常中文名原样保留(目录名要人看得懂)');
}

console.log('\n【六】连接复用的判据');
{
    const a = { provider: 'adspower-attach', apiBase: '', profileId: 'k1', endpoint: '', apiKey: '', closeOnFinish: false };
    const b = { ...a };
    const c = { ...a, profileId: 'k2' };
    const d = { provider: 'manual', apiBase: '', profileId: '', endpoint: 'http://127.0.0.1:9222', apiKey: '', closeOnFinish: false };
    check(hostKeyOf(a) === hostKeyOf(b), '同一台浏览器同键 —— 两个任务因此只连一次、共用一条连接');
    check(hostKeyOf(a) !== hostKeyOf(c), '换环境就换键(否则会把两个环境当成同一台)');
    check(hostKeyOf(a) !== hostKeyOf(d), '接入方式不同即不同键');
    check(hostKeyOf({ ...a, profileId: ' k1 ' }) === hostKeyOf(a), '前后空格不算差异(多打个空格不该白连一次)');
}

console.log('\n【七】自家窗口登记处:回放不能挑中监听窗口');
{
    registry.resetWatchTargets();
    check(registry.watchTargetCount() === 0 && !registry.isWatchTarget('T1'), '起始为空');
    registry.registerWatchTarget('T1');
    registry.registerWatchTarget('T2');
    check(registry.isWatchTarget('T1') && registry.watchTargetCount() === 2, '登记得进去');
    registry.unregisterWatchTarget('T1');
    check(!registry.isWatchTarget('T1') && registry.isWatchTarget('T2'), '注销只注销那一个');
    registry.registerWatchTarget('');
    check(registry.watchTargetCount() === 1, '空 id 不入册(登记表里留个不存在的 id,回放会永远避让一扇根本不在的窗)');

    // 判据必须是 targetId 而不是 URL:被监听的页和被回放的页**可以是同一个网址**
    const runner = fs.readFileSync('src/core/macro-runner.ts', 'utf-8');
    const seg = /const pages = context\.pages\(\);[\s\S]*?const page =[\s\S]*?;/.exec(runner)?.[0] || '';
    check(
        seg.includes('collectWatchOwnedPages') && seg.indexOf('collectWatchOwnedPages') < seg.indexOf('const page ='),
        '回放在**挑目标页之前**先把监听窗口摘出去'
    );
    check(
        seg.includes('candidates') && !/pages\.find\(/.test(seg),
        '挑页是在摘剩下的候选里挑,而不是在全量 pages 里挑'
    );
    check(
        !/isWatchTarget\([^)]*url/i.test(runner),
        '判据是 targetId 不是 URL —— 被监听页与被回放页可以是同一个网址'
    );
}

fs.rmSync(tmp, { recursive: true, force: true });

console.log('\n────────── 结论 ──────────');
console.log(failed ? '❌ 有断言未通过,见上。' : '✅ 多任务这一步的存储、复用判据与回放避让都成立。');
process.exit(failed ? 1 : 0);
