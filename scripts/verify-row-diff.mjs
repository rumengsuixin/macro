// 离线自检:验证「行级 diff」(core/row-diff.ts)。不需网络、不启浏览器。
// 覆盖:
//   ① 配了 rowKey:新增/移除/改值三类各自归位,改值精确到「哪行哪字段从什么变成什么」
//   ② 一行改多个字段 → changed 扁平成多条,changedRowCount 按行去重
//   ③ 不配 rowKey(内容哈希兜底):改过的行表现为「移除 1 + 新增 1」,认不出改值
//   ④ 字段插入顺序不同、内容相同 → 内容哈希下仍算同一行(不误报)
//   ⑤ rowKey 字段缺值 → 该行退回内容哈希,fallbackKeyed 计数
//   ⑥ 重复键:按出现顺序配对,多出来的算增删,duplicateKeys 记录该键
//   ⑦ 疑似批量丢失 massRemoval:整批消失且无新增无改值才判;行数不足 5 / 比例不足 0.5 / 伴随新增 均不判
//   ⑧ describeDiff 摘要:含各类计数、列出具体变化、massRemoval 时带警告后缀
// 用法:npm run build && node scripts/verify-row-diff.mjs
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { diffRows, describeDiff } = require('../dist/core/row-diff.js');

let failed = false;
function check(cond, label) {
    console.log(`${cond ? '✅' : '❌'} ${label}`);
    if (!cond) failed = true;
}

// ── ① 配了 rowKey:增 / 删 / 改各归其位 ──────────────────────────────
{
    const prev = [
        { 订单号: 'T1', 金额: '100', 状态: '待付' },
        { 订单号: 'T2', 金额: '200', 状态: '已付' },
        { 订单号: 'T3', 金额: '300', 状态: '已付' },
    ];
    const next = [
        { 订单号: 'T1', 金额: '155', 状态: '待付' },
        { 订单号: 'T3', 金额: '300', 状态: '已付' },
        { 订单号: 'T4', 金额: '400', 状态: '待付' },
    ];
    const d = diffRows(prev, next, '订单号');
    check(d.keyField === '订单号', '① keyField 记录实际使用的行键');
    check(d.added.length === 1 && d.added[0].订单号 === 'T4', '① 新增行只有 T4');
    check(d.removed.length === 1 && d.removed[0].订单号 === 'T2', '① 移除行只有 T2');
    check(
        d.changed.length === 1 &&
            d.changed[0].key === 'T1' &&
            d.changed[0].field === '金额' &&
            d.changed[0].from === '100' &&
            d.changed[0].to === '155',
        '① 改值精确到 T1 金额 100 → 155'
    );
    check(d.changedRowCount === 1, '① changedRowCount = 1');
    check(d.unchanged === 1, '① T3 计入 unchanged');
    check(d.fallbackKeyed === 0 && d.duplicateKeys.length === 0, '① 键完好:无兜底、无重复');
}

// ── ② 一行改多字段:changed 扁平、行数去重 ──────────────────────────
{
    const prev = [{ 订单号: 'T1', 金额: '100', 状态: '待付' }];
    const next = [{ 订单号: 'T1', 金额: '155', 状态: '已付' }];
    const d = diffRows(prev, next, '订单号');
    check(d.changed.length === 2, '② 一行改 2 字段 → changed 2 条(扁平)');
    check(d.changedRowCount === 1, '② changedRowCount 仍为 1(按行去重)');
    check(
        d.changed.every((c) => c.key === 'T1') &&
            d.changed.some((c) => c.field === '金额') &&
            d.changed.some((c) => c.field === '状态'),
        '② 两条分别是金额与状态'
    );
}

// ── ③ 不配 rowKey:改值退化成「移除 1 + 新增 1」 ────────────────────
{
    const prev = [
        { 订单号: 'T1', 金额: '100' },
        { 订单号: 'T2', 金额: '200' },
    ];
    const next = [
        { 订单号: 'T1', 金额: '155' },
        { 订单号: 'T2', 金额: '200' },
    ];
    const d = diffRows(prev, next);
    check(d.keyField === null, '③ 未配 rowKey → keyField 为 null');
    check(d.changed.length === 0, '③ 内容哈希下认不出改值(changed 为空)');
    check(
        d.added.length === 1 && d.added[0].金额 === '155' && d.removed.length === 1 && d.removed[0].金额 === '100',
        '③ 改过的行表现为移除 1 + 新增 1'
    );
    check(d.unchanged === 1, '③ 没动的 T2 仍算 unchanged');
    check(d.fallbackKeyed === 0, '③ 未配 rowKey 时不计 fallbackKeyed(那不是「选错键」)');
}

// ── ④ 字段插入顺序不同、内容相同 → 内容哈希下不误报 ────────────────
{
    const prev = [{ 订单号: 'T1', 金额: '100' }];
    const next = [{ 金额: '100', 订单号: 'T1' }];
    const d = diffRows(prev, next);
    check(
        d.added.length === 0 && d.removed.length === 0 && d.changed.length === 0 && d.unchanged === 1,
        '④ 字段顺序不同但内容相同 → 判为同一行、无变化'
    );
}

// ── ⑤ rowKey 字段缺值 → 该行退回内容哈希并计数 ─────────────────────
{
    const prev = [
        { 订单号: 'T1', 金额: '100' },
        { 订单号: '', 金额: '999' },
    ];
    const next = [
        { 订单号: 'T1', 金额: '100' },
        { 订单号: '', 金额: '999' },
    ];
    const d = diffRows(prev, next, '订单号');
    check(d.fallbackKeyed === 2, '⑤ 两轮各一行缺键 → fallbackKeyed = 2');
    check(
        d.added.length === 0 && d.removed.length === 0 && d.unchanged === 2,
        '⑤ 缺键行靠内容哈希仍能对上(内容没变就不算增删)'
    );
}

// ── ⑥ 重复键:按顺序配对,多出来的算增删,记入 duplicateKeys ────────
{
    const prev = [
        { 订单号: 'T1', 金额: '100' },
        { 订单号: 'T1', 金额: '200' },
    ];
    const next = [{ 订单号: 'T1', 金额: '100' }];
    const d = diffRows(prev, next, '订单号');
    check(d.duplicateKeys.includes('T1'), '⑥ 重复键 T1 被记录');
    check(d.changed.length === 0 && d.unchanged === 1, '⑥ 首个按顺序配对且无变化');
    check(d.removed.length === 1 && d.removed[0].金额 === '200', '⑥ 多出来的那条算移除');
}
{
    // 内容哈希下的「重复」= 两行一模一样,合法,不该报重复键
    const rows = [
        { 名称: 'A', 值: '1' },
        { 名称: 'A', 值: '1' },
    ];
    const d = diffRows(rows, rows);
    check(d.duplicateKeys.length === 0, '⑥ 未配 rowKey 时不报重复键(内容相同的两行合法)');
    check(d.unchanged === 2, '⑥ 两行都算 unchanged');
}

// ── ⑦ 疑似批量丢失 massRemoval ─────────────────────────────────────
{
    const prev = Array.from({ length: 10 }, (_, i) => ({ 订单号: `T${i}`, 金额: `${i}` }));
    const d = diffRows(prev, [], '订单号');
    check(d.massRemoval === true, '⑦ 10 行全消失、无新增无改值 → 判疑似批量丢失');
}
{
    const prev = Array.from({ length: 10 }, (_, i) => ({ 订单号: `T${i}`, 金额: `${i}` }));
    const next = prev.slice(0, 6); // 只掉 4 行 = 40% < 50%
    const d = diffRows(prev, next, '订单号');
    check(d.removed.length === 4 && d.massRemoval === false, '⑦ 掉 40% 未过比例门槛 → 不判');
}
{
    const prev = Array.from({ length: 4 }, (_, i) => ({ 订单号: `T${i}`, 金额: `${i}` }));
    const d = diffRows(prev, [], '订单号');
    check(d.massRemoval === false, '⑦ 只有 4 行(不足 5)→ 比例无意义,不判');
}
{
    // 真的换了一批数据:大量移除但同时有新增 → 不是丢失
    const prev = Array.from({ length: 10 }, (_, i) => ({ 订单号: `A${i}`, 金额: `${i}` }));
    const next = Array.from({ length: 10 }, (_, i) => ({ 订单号: `B${i}`, 金额: `${i}` }));
    const d = diffRows(prev, next, '订单号');
    check(d.massRemoval === false, '⑦ 整批换新(有新增)→ 不判为丢失');
}
{
    const prev = Array.from({ length: 10 }, (_, i) => ({ 订单号: `T${i}`, 金额: `${i}` }));
    const next = prev.slice(0, 3).map((r) => ({ ...r, 金额: '999' }));
    const d = diffRows(prev, next, '订单号');
    check(d.changed.length > 0 && d.massRemoval === false, '⑦ 伴随改值 → 不判为丢失');
}

// ── ⑧ describeDiff 摘要 ────────────────────────────────────────────
{
    const prev = [
        { 订单号: 'T1', 金额: '100' },
        { 订单号: 'T2', 金额: '200' },
    ];
    const next = [
        { 订单号: 'T1', 金额: '155' },
        { 订单号: 'T3', 金额: '300' },
    ];
    const text = describeDiff(diffRows(prev, next, '订单号'));
    console.log(`   摘要:${text}`);
    check(text.includes('新增 1 行'), '⑧ 摘要含新增计数');
    check(text.includes('移除 1 行'), '⑧ 摘要含移除计数');
    check(text.includes('1 行共 1 处字段变化'), '⑧ 摘要含改值计数');
    check(text.includes('T1 金额 100 → 155'), '⑧ 摘要列出具体变化');
}
{
    const text = describeDiff(diffRows([], [], '订单号'));
    check(text === '无变化', '⑧ 没有任何变化时摘要为「无变化」');
}
{
    const prev = Array.from({ length: 10 }, (_, i) => ({ 订单号: `T${i}`, 金额: `${i}` }));
    const text = describeDiff(diffRows(prev, [], '订单号'));
    console.log(`   摘要:${text}`);
    check(text.includes('疑似批量丢失'), '⑧ massRemoval 时摘要带警告后缀');
}
{
    // 超过展示上限时不丢数据:摘要省略,但 RowDiff 里条数完整
    const prev = Array.from({ length: 6 }, (_, i) => ({ 订单号: `T${i}`, 金额: `${i}` }));
    const next = prev.map((r) => ({ ...r, 金额: `${r.金额}9` }));
    const d = diffRows(prev, next, '订单号');
    const text = describeDiff(d);
    check(d.changed.length === 6, '⑧ RowDiff 里 6 处变化一条不少');
    check(text.includes('等共 6 处'), '⑧ 摘要只省略展示,并注明总数');
}

console.log(failed ? '\n❌ 行级 diff 自检未通过' : '\n✅ 行级 diff 自检全部通过');
process.exit(failed ? 1 : 0);
