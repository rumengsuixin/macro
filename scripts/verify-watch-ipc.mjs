// 旁路监听 IPC 接线自检(离线,纯静态比对)。
//
// 这条链路有四段:主进程 handle → preload invoke → ElectronAPI 类型 → 渲染层调用。
// 其中**频道名是字符串**,任意一段拼错都不会编译报错,只会在运行时静默变成「点了没反应」——
// 这正是类型检查覆盖不到、又最容易在改名时漏改的地方,所以单独立一条检查把四段钉在一起。
//
// 顺带钉住四条安全底线。它们不是风格问题:任何一条被改掉,程序就会在**用户正在用的浏览器**里越界。
import fs from 'node:fs';

const main = fs.readFileSync('src/main/main.ts', 'utf-8');
const preload = fs.readFileSync('src/main/preload.ts', 'utf-8');
const renderer = fs.readFileSync('src/renderer/renderer.ts', 'utf-8');
const html = fs.readFileSync('src/renderer/index.html', 'utf-8');
// 安全底线是对**整个监听内核**的断言,不是对某个文件的。内核已按职责拆成 watch-host /
// watch-window / watch-download / watch-task + passive-watcher 门面,故这里读整组文件拼起来查 ——
// 「noDefaults 还在不在」与它写在哪个文件里无关,而写死单个文件路径会让每次拆分都误报一次。
const watcher = fs
    .readdirSync('src/core')
    .filter(
        (n) =>
            n === 'passive-watcher.ts' ||
            n === 'window-pool.ts' ||
            (n.startsWith('watch-') && n.endsWith('.ts'))
    )
    .map((n) => fs.readFileSync('src/core/' + n, 'utf-8'))
    .join('\n');

let pass = 0;
let fail = 0;
const check = (ok, label, extra) => {
    console.log('  ' + (ok ? '✔' : '✘') + ' ' + label + (extra ? ' —— ' + extra : ''));
    if (ok) pass++;
    else fail++;
};

// 频道名 → 渲染层暴露的方法名
const CHANNELS = {
    'watch-start': 'startWatch',
    'watch-stop': 'stopWatch',
    'watch-status': 'watchStatus',
    'open-watch-dir': 'openWatchDir',
    // 多任务:任务表的增删改查与逐条起停。断了其中一段,面板上就会出现「点了没反应」
    'watch-tasks-list': 'listWatchTasks',
    'watch-task-save': 'saveWatchTask',
    'watch-task-delete': 'deleteWatchTask',
    'watch-task-start': 'startWatchTask',
    'watch-task-stop': 'stopWatchTask',
    'watch-tasks-start-all': 'startAllWatchTasks',
    'watch-stop-all': 'stopAllWatch',
};
const PUSH_CHANNEL = 'watch-update';

// handle 的参数常常换行写(长签名),所以用正则容忍空白,不能拿字面串去 includes
const handles = (src, ch) => new RegExp("ipcMain\\.handle\\(\\s*'" + ch + "'").test(src);
const invokes = (src, ch) => new RegExp("ipcRenderer\\.invoke\\(\\s*'" + ch + "'").test(src);

console.log('【一】请求/响应频道四段对齐');
for (const [ch, method] of Object.entries(CHANNELS)) {
    const inMain = handles(main, ch);
    const inPreload = invokes(preload, ch);
    const inApiType = new RegExp('\\b' + method + '\\s*\\(').test(renderer);
    const called = renderer.includes(`window.electronAPI.${method}(`);
    check(
        inMain && inPreload && inApiType && called,
        ch + ' → ' + method,
        [
            inMain ? '' : '主进程缺 handle',
            inPreload ? '' : 'preload 缺 invoke',
            inApiType ? '' : '渲染层类型缺声明',
            called ? '' : '渲染层没调用',
        ]
            .filter(Boolean)
            .join('、') || '四段齐全'
    );
}

console.log('\n【二】推送频道两端对齐');
check(
    main.includes(`send('${PUSH_CHANNEL}'`) && preload.includes(`ipcRenderer.on('${PUSH_CHANNEL}'`),
    PUSH_CHANNEL + ' 主进程推送 ↔ preload 订阅'
);
check(renderer.includes('window.electronAPI.onWatchUpdate('), '渲染层订阅了推送');

console.log('\n【三】面板 DOM 元素齐全(byId 找不到会在启动时直接抛错,面板整个起不来)');
const IDS = [
    'watch-panel', 'watch-title', 'watch-provider', 'watch-profileid', 'watch-endpoint',
    'watch-url', 'watch-interval', 'watch-reload', 'watch-extract',
    'watch-row-profile', 'watch-row-endpoint', 'watch-copy-extract',
    'watch-start', 'watch-stop', 'watch-open-dir', 'watch-status', 'watch-status-text', 'watch-events',
    'watch-download', 'watch-rowkey',
    'watch-task-name', 'watch-task-save', 'watch-tasks', 'watch-start-all', 'watch-stop-all',
];
const missing = IDS.filter((id) => !html.includes(`id="${id}"`));
check(missing.length === 0, IDS.length + ' 个元素 id 都在 index.html 里', missing.length ? '缺:' + missing.join('、') : '');

console.log('\n【三b】下载捕获这条支线也四段贯通');
check(renderer.includes('downloadPattern,'), '渲染层把通配传了下去');
check(preload.includes('downloadPattern?: string;'), 'preload 类型带上了它');
// 目录仍然由程序算、不让用户填(填错路径是穿越与误写的第一来源),
// 但多任务后必须**每个任务一间**:混在一起时跨任务同名下载会互相顶掉。
check(
    main.includes("path.join(base, 'downloads')") && main.includes('taskOutDir(watchDir, id)'),
    '下载目录由程序算,且每个任务一间(watch/<任务id>/downloads)'
);
check(main.includes('watch-update'), '捕获到下载有推送回 UI 的通道');
check(renderer.includes("info.kind === 'download'"), '渲染层认得 download 这类事件');

console.log('\n【三c】行键与空采集这两条新支线也四段贯通');
// 行键:填错(选了每轮都变的字段)比不填更糟,所以输入框必须带说明,不能只是个光秃秃的框
check(renderer.includes('rowKey: watchRowKey.value.trim(),'), '渲染层把行键传了下去');
check(preload.includes('rowKey?: string;'), 'preload 类型带上了它');
check(main.includes('rowKey: opts.rowKey,'), '主进程把它交给了监听内核');
check(/id="watch-rowkey"[^>]*title="/.test(html), '行键输入框带了说明(填错比不填更糟,不能只给个光秃秃的框)');
// 空采集:这条链断了就退回「静默失败」——采不到东西时面板与正常轮次一字不差
check(watcher.includes('checkEmptyHarvest'), '内核判「什么也没采到」');
check(main.includes('empty: info.empty,'), '主进程把 empty 推给了 UI');
check(renderer.includes('info.empty'), '渲染层据此把措辞说得和正常轮次不一样');
check(renderer.includes('consecutiveEmpty'), '状态行也显示连续空采集轮次');

console.log('\n【三d】多任务这条支线');
check(main.includes('new WatchManager()'), '主进程改由 WatchManager 承载(不再是单个 activeWatcher)');
check(main.includes("const DEFAULT_WATCH_TASK = 'default'"), "老的三个频道映射到固定任务 id default(单任务用法一字未改)");
check(main.includes('taskId: id'), '每条推送都带 taskId —— 否则多路事件混在一起分不清谁是谁');
check(preload.includes('taskId?: string;'), 'preload 事件类型带上了 taskId');
check(renderer.includes('info.taskId'), '渲染层按 taskId 给事件行标出处');
check(main.includes("app.on('before-quit'"), '退出前收尾监听窗口 —— 否则我们开的窗会留在用户的浏览器里');
// 停单条必须只关它自己那扇窗:用 closeAll 会把同一台浏览器上别的任务的窗一起关掉
// 停单条任务时若图省事调 closeAll,会把同一台浏览器上**别的任务**的窗一并关掉 ——
// 症状是「停了 A,B 也不采了」,而 B 的状态还显示运行中,极难查。
check(
    /async stop\(id: string\)[\s\S]*?closeSlot\(id\)/.test(watcher),
    '停单个任务只关它那一扇窗(closeSlot,不是 closeAll)'
);

console.log('\n【四】安全底线(改坏了就等于在用户浏览器里乱来)');
check(watcher.includes('noDefaults: true'), '监听连接用 noDefaults —— 否则会接管用户自己的下载');
check(watcher.includes('Target.closeTarget'), '收尾用 Target.closeTarget 只关自己那一个窗口');
// stopFn 是「归还环境」的钩子。接管场景下这个浏览器不是我们启的,连调都不该调 ——
// 只允许出现「赋值」和「置空」,一旦出现调用形态 stopFn(...) 就是越界。
check(!/stopFn\s*\(/.test(watcher) && !/stopFn\?\.\(/.test(watcher), '从不调用 provider 的 stop() —— 无权关用户的浏览器');
check(watcher.includes("windowState: 'minimized'"), '监听窗口最小化 —— 否则会盖住用户窗口,害其被浏览器降频');
// 命中的每条请求都会被 failRequest 掐掉;通配写成 `*` 就等于把监听页自己掐死。
// 这条守卫掉了不会编译报错,只会变成「开了下载捕获就白屏」,所以钉住它。
check(/pattern === '\*'/.test(watcher), '拒绝把下载通配写成 * —— 那会掐死监听页自身的响应');
check(watcher.includes("errorReason: 'Aborted'"), '下载收尾用 failRequest(Aborted) —— 唯一不在用户下载目录留痕的做法');
check(watcher.includes('setFocusEmulationEnabled'), '给监听窗口单独开焦点模拟 —— 最小化后不这么做,自己就被降频到没法采集');
// 只看 ensureDirs 的函数体:watchDir 混进去,就会在只读目录/满盘时让**所有**回放一起失败
const body = /function ensureDirs\(\)[\s\S]*?\n}/.exec(main)?.[0] || '';
check(main.includes('const watchDir') && body.length > 0 && !body.includes('watchDir'), 'watch 目录懒建,没混进 ensureDirs()');

console.log('\n────────── 结论 ──────────');
console.log('  通过 ' + pass + ' 项,失败 ' + fail + ' 项');
console.log(fail === 0 ? '✔ 旁路监听接线完整。' : '✘ 有断言未通过,见上。');
process.exit(fail === 0 ? 0 : 1);
