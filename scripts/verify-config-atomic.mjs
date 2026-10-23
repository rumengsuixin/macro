// 配置文件「写坏 / 读坏后被覆盖」防丢数据自检(离线,全部在系统临时目录里跑,不碰项目 config/)。
// 背景:保存是直接覆盖原文件(写到一半中断 → 半截文件);读到坏文件又悄悄回退默认,
// 用户随后在界面上保存一次(读出默认 → 改一项 → 整份写回),原内容就永久没了。
//
// 验证四块:
//   ① 原子写:内容与旧写法逐字节一致、不留临时文件。
//   ② 写到一半出错:旧写法复现「原文件变半截」;新写法原文件完好、报错、不留临时文件。
//   ③ 真杀进程:子进程反复保存,随机时刻强杀 —— 新写法每次留下的都是完整的某一版。
//   ④ 坏文件留档:5 个会被程序写回的配置,手误写坏后 → 原样留档 + 报错一次;
//      随后照常在界面上保存,原内容仍能从留档里完整找回;同一份坏内容重复读取 / 重启都不重复留档。
//
// 用法:npm run build 后 node scripts/verify-config-atomic.mjs
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const dist = (p) => path.join(root, 'dist', p);
const { saveJsonConfig, writeFileAtomic } = require(dist('core/json-config.js'));
const { loadWatchTasks, saveWatchTasks, upsertWatchTask } = require(dist('storage/watch-task-store.js'));
const { loadReplayProfile, setActiveProfile } = require(dist('storage/replay-profile-store.js'));
const { loadHooksConfig, setHooksEnabled } = require(dist('core/hooks-config.js'));
const { loadBrowserConfig, saveBrowserConfig } = require(dist('storage/browser-config-store.js'));
const { loadBankIntegrateConfig } = require(dist('core/post-processors/bank-integrate-config.js'));

const out = (s) => process.stdout.write(`${s}\n`);
let logs = [];
console.log = (...a) => logs.push(a.join(' '));
console.error = (...a) => logs.push(a.join(' '));

let failed = 0;
function assert(cond, msg) {
    out(`  ${cond ? '✅' : '❌'} ${msg}`);
    if (!cond) {
        failed += 1;
    }
}
const parses = (file) => {
    try {
        JSON.parse(fs.readFileSync(file, 'utf-8'));
        return true;
    } catch {
        return false;
    }
};
const tmpLeft = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
const backupsOf = (dir, name) => fs.readdirSync(dir).filter((f) => f.startsWith(`${name}.broken-`) && f.endsWith('.json'));
const mkdir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `macro-cfg-${tag}-`));
// 模拟手改时多打了一个逗号:{ ... ,}
const typo = (file) => fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(/\}\s*$/, ',}\n'));

// 修复前的保存写法,原样搬来作对照
const oldSave = (file, cfg) => fs.writeFileSync(file, JSON.stringify(cfg, null, 4), 'utf-8');

// ---------- ① ----------
out('\n① 原子写');
{
    const dir = mkdir('basic');
    const cfg = { a: 1, 中文: '值', list: [1, 2, 3] };
    oldSave(path.join(dir, 'old.json'), cfg);
    saveJsonConfig(path.join(dir, 'new.json'), cfg);
    assert(
        fs.readFileSync(path.join(dir, 'old.json')).equals(fs.readFileSync(path.join(dir, 'new.json'))),
        '写出的内容与修复前逐字节一致(格式不变)'
    );
    saveJsonConfig(path.join(dir, 'new.json'), { a: 2 });
    assert(JSON.parse(fs.readFileSync(path.join(dir, 'new.json'), 'utf-8')).a === 2, '覆盖已有文件成功');
    assert(tmpLeft(dir).length === 0, '不留临时文件');
}

// ---------- ② ----------
out('\n② 写到一半出错(模拟磁盘满 / 写入中断)');
{
    const dir = mkdir('halfway');
    const big = { rows: Array.from({ length: 2000 }, (_, i) => ({ i, v: 'x'.repeat(50) })) };
    const origWrite = fs.writeFileSync;
    // 只写进前一半就抛错
    const armHalfWrite = () => {
        fs.writeFileSync = (target, data, ...rest) => {
            const s = typeof data === 'string' ? data : String(data);
            origWrite(target, s.slice(0, Math.floor(s.length / 2)), ...rest);
            throw new Error('模拟:写到一半中断');
        };
    };

    const oldFile = path.join(dir, 'old.json');
    oldSave(oldFile, big);
    armHalfWrite();
    try {
        oldSave(oldFile, { ...big, version: 2 });
    } catch {
        /* 预期抛错 */
    }
    fs.writeFileSync = origWrite;
    assert(!parses(oldFile), '[修复前] 复现:原文件被写成半截,已无法读取');

    const newFile = path.join(dir, 'new.json');
    saveJsonConfig(newFile, big);
    const before = fs.readFileSync(newFile);
    armHalfWrite();
    let threw = false;
    try {
        saveJsonConfig(newFile, { ...big, version: 2 });
    } catch {
        threw = true;
    }
    fs.writeFileSync = origWrite;
    assert(threw, '[修复后] 保存失败会抛错(调用方知道没存上)');
    assert(fs.readFileSync(newFile).equals(before), '[修复后] 原文件一个字节都没变');
    assert(tmpLeft(dir).length === 0, '[修复后] 半截的临时文件已清掉');
}

// ---------- ③ ----------
out('\n③ 真杀进程:保存途中强行结束子进程');
async function killTrial(mode, rounds) {
    const dir = mkdir(`kill-${mode}`);
    const file = path.join(dir, 'cfg.json');
    // 每版约 4MB,写一次要一会儿,好让强杀落在写入途中
    const child = `
const fs = require('fs');
const { saveJsonConfig } = require(${JSON.stringify(dist('core/json-config.js'))});
const file = ${JSON.stringify(file)};
const pad = 'y'.repeat(4 * 1024 * 1024);
let v = 0;
for (;;) {
    v += 1;
    const cfg = { version: v, pad };
    if (${JSON.stringify(mode)} === 'old') fs.writeFileSync(file, JSON.stringify(cfg, null, 4), 'utf-8');
    else saveJsonConfig(file, cfg);
}`;
    let broken = 0;
    for (let i = 0; i < rounds; i++) {
        const p = spawn(process.execPath, ['-e', child], { stdio: 'ignore' });
        await new Promise((r) => setTimeout(r, 300 + Math.random() * 400));
        p.kill('SIGKILL');
        await new Promise((r) => p.on('exit', r));
        if (fs.existsSync(file) && !parses(file)) {
            broken += 1;
            fs.rmSync(file); // 下一轮从头开始
        }
    }
    return { broken, dir };
}
{
    const rounds = 20;
    const oldRes = await killTrial('old', rounds);
    // 仅供参考:旧写法要强杀恰好落在「清空原文件 → 写完」之间才会坏,次数看时机、可能为 0;
    // 断电 / 蓝屏 / 磁盘满的稳定复现由 ② 负责。这里断言的是新写法在强杀下一次都不坏。
    out(`  ℹ️ [修复前] ${rounds} 次强杀里有 ${oldRes.broken} 次留下了读不出来的文件(看时机,仅供参考)`);
    const newRes = await killTrial('new', rounds);
    assert(newRes.broken === 0, `[修复后] ${rounds} 次强杀,每次留下的都是完整可读的某一版`);
    assert(tmpLeft(newRes.dir).length <= 1, '[修复后] 残留临时文件最多 1 个(固定名,下次保存覆盖,不会越攒越多)');
}

// ---------- ④ ----------
out('\n④ 坏文件:原样留档,随后在界面上保存也找得回原内容');

/**
 * 通用流程:准备一份有内容的配置 → 手误写坏 → 读(应留档 + 报错)→ 再读两次(不重复)
 * → 模拟界面保存一次 → 留档里的内容修好后应与原内容一致。
 * prepare(file) 写出原配置;load(file) 读;uiSave(file) 模拟用户在界面上操作一次;
 * same(a, b) 判断「修好的留档」与原配置是否一致。
 */
function brokenCase(label, name, prepare, load, uiSave, same) {
    const dir = mkdir(name);
    const file = path.join(dir, `${name}.json`);
    prepare(file);
    const original = JSON.parse(fs.readFileSync(file, 'utf-8'));
    typo(file);
    const brokenBytes = fs.readFileSync(file);

    logs = [];
    load(file);
    const bks = backupsOf(dir, name);
    assert(bks.length === 1, `[${label}] 读到坏文件 → 自动留档 1 份(${bks[0] ?? '无'})`);
    assert(bks.length === 1 && fs.readFileSync(path.join(dir, bks[0])).equals(brokenBytes), `[${label}] 留档与坏文件逐字节一致`);
    const errLines = logs.filter((l) => l.includes('格式有误'));
    assert(errLines.length === 1 && errLines[0].includes(bks[0] ?? '?'), `[${label}] 日志报错 1 次,并写明备份位置`);

    logs = [];
    load(file);
    load(file);
    assert(backupsOf(dir, name).length === 1 && !logs.some((l) => l.includes('格式有误')), `[${label}] 再读两次:不重复留档、不重复报错`);

    uiSave(file);
    assert(parses(file), `[${label}] 界面上照常能保存(文件已被默认内容 + 本次改动覆盖)`);
    const repaired = JSON.parse(
        fs.readFileSync(path.join(dir, bks[0]), 'utf-8').replace(/,\}\s*$/, '}')
    );
    assert(same(original, repaired), `[${label}] 原内容仍能从留档里完整找回`);
    return { dir, file, name };
}

const restartCheck = [];

// 监听任务表:5 个任务,写坏后在面板上新建 1 个
restartCheck.push(
    brokenCase(
        '监听任务表',
        'watch-tasks',
        (f) => {
            let cfg = { tasks: [] };
            for (let i = 1; i <= 5; i++) {
                cfg = upsertWatchTask(cfg, { id: `t${i}`, name: `任务${i}`, url: `https://example.com/${i}` });
            }
            saveWatchTasks(f, cfg);
        },
        (f) => loadWatchTasks(f),
        (f) => saveWatchTasks(f, upsertWatchTask(loadWatchTasks(f), { id: 'new', name: '新任务', url: 'https://example.com/new' })),
        (a, b) => JSON.stringify(a) === JSON.stringify(b) && a.tasks.length === 5
    )
);

// 回放行为档:模板(含自定义档),写坏后在顶栏切到 default
brokenCase(
    '回放行为档',
    'replay-profile',
    (f) => loadReplayProfile(f), // 不存在 → 写模板
    (f) => loadReplayProfile(f),
    (f) => setActiveProfile(f, 'default'),
    (a, b) => JSON.stringify(a) === JSON.stringify(b) && Object.keys(a.profiles ?? {}).length > 1
);

// 事件钩子:模板(含示例),写坏后点一下总开关
brokenCase(
    '事件钩子',
    'hooks',
    (f) => loadHooksConfig(f),
    (f) => loadHooksConfig(f),
    (f) => setHooksEnabled(f, true),
    (a, b) => JSON.stringify(a) === JSON.stringify(b)
);

// 浏览器设置:配好 AdsPower,写坏后勾一个选项
brokenCase(
    '浏览器设置',
    'browser-config',
    (f) => {
        const c = loadBrowserConfig(f, 'C:/profile');
        c.launchMode = 'external';
        c.external = { ...c.external, provider: 'adspower', apiKey: 'KEY-123', profileId: 'k1abc' };
        saveBrowserConfig(f, c);
    },
    (f) => loadBrowserConfig(f, 'C:/profile'),
    (f) => saveBrowserConfig(f, { ...loadBrowserConfig(f, 'C:/profile'), persistProfile: true }),
    (a, b) => JSON.stringify(a) === JSON.stringify(b) && b.external?.apiKey === 'KEY-123'
);

// 银行整合:模板,写坏后在配置中心保存(主进程同样走 saveJsonConfig)
brokenCase(
    '银行整合',
    'bank-integrate',
    (f) => loadBankIntegrateConfig(f),
    (f) => loadBankIntegrateConfig(f),
    (f) => saveJsonConfig(f, loadBankIntegrateConfig(f)),
    (a, b) => JSON.stringify(a) === JSON.stringify(b)
);

// 重启后再读同一份坏内容:新进程里不再新增留档
{
    const { dir, file, name } = restartCheck[0];
    typo(file); // 再弄坏一次(内容与上次不同)
    loadWatchTasks(file);
    const n1 = backupsOf(dir, name).length;
    const child = `require(${JSON.stringify(dist('storage/watch-task-store.js'))}).loadWatchTasks(${JSON.stringify(file)});`;
    await new Promise((r) => spawn(process.execPath, ['-e', child], { stdio: 'ignore' }).on('exit', r));
    assert(n1 === 2 && backupsOf(dir, name).length === 2, '内容不同的坏文件各留 1 份;重启程序再读同一份,不新增留档');
}

// 文件修好后:正常读取,不再留档、不再报错
{
    const dir = mkdir('fixed');
    const file = path.join(dir, 'hooks.json');
    loadHooksConfig(file);
    typo(file);
    loadHooksConfig(file);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(/,\}\s*$/, '}\n'));
    logs = [];
    const cfg = loadHooksConfig(file);
    assert(
        backupsOf(dir, 'hooks').length === 1 && !logs.some((l) => l.includes('格式有误')) && typeof cfg.enabled === 'boolean',
        '修好原文件后:正常读取,不再报错、不新增留档'
    );
}

// writeFileAtomic 直接调用(事件钩子导入 / AI 配置用)
{
    const dir = mkdir('raw');
    const file = path.join(dir, 'x.json');
    writeFileAtomic(file, '{"k":"中文"}');
    assert(fs.readFileSync(file, 'utf-8') === '{"k":"中文"}' && tmpLeft(dir).length === 0, 'writeFileAtomic 原样写入任意文本');
}

if (failed > 0) {
    out(`\n❌ 未通过 ${failed} 项`);
    process.exit(1);
}
out('\n✅ 全部通过');
process.exit(0);
