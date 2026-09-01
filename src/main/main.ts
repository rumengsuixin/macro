// Electron 主进程入口:创建窗口、注册 IPC、持有 Playwright 回放引擎。
// 注:runtime-bootstrap 必须放在所有 import 最前(尤其在引入 macro-runner/playwright 之前),
// 它负责在 playwright 初始化前设好 PLAYWRIGHT_BROWSERS_PATH,否则自带 Chromium 路径不生效。
import './runtime-bootstrap';
import { app, BrowserWindow, ipcMain, dialog, shell, session, Notification, type Cookie, type WebContents } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { MacroRunner } from '../core/macro-runner';
import { createResumeStore } from '../core/resume-store';
import { sanitizeFilename } from '../core/template-util';
import { exportToExcel } from '../core/excel-exporter';
import { fieldsToColumnSpecs, collectExtractFields } from '../core/field-transform';
import { setLogSink, logInfo, logError } from '../core/logger';
import { saveMacro, loadMacro, saveMacroCaptures, loadMacroCaptures, listMacros } from '../storage/macro-store';
import { loadBrowserConfig, saveBrowserConfig } from '../storage/browser-config-store';
import { listBrowserProviders, startExternalBrowser } from '../core/browser-providers';
import { chromium } from 'playwright';
import { loadRequestRules } from '../storage/request-rules-store';
import { sectionEnabled } from '../core/request-rewrite';
import { loadReplayProfile, resolveActiveProfile, setActiveProfile } from '../storage/replay-profile-store';
import { loadHooksConfig, setHooksEnabled } from '../core/hooks-config';
import { dispatchHooks } from '../core/hooks-dispatcher';
import type { HooksConfig } from '../core/macro-types';
// 注:RequestInterceptor(录制端 CDP 拦截器)已不再由主进程接线——拦截模块仅在回放阶段生效(见 did-attach-webview)。
// 类文件仍保留(供自检脚本 verify-request-intercept / verify-timeline-record 直接实例化)。
import { generateExtract, fixSelector, listProfiles, loadAiConfig, getConfigPath, importAiConfig, type GenerateInput, type FixSelectorInput } from '../core/ai-extract';
import { runPostProcessors, listPostProcessors } from '../core/post-processors';
import { applyBankConfigToManifests } from '../core/post-processors/bank-integrate';
import type { WatchOptions, WatchStatus } from '../core/passive-watcher';
import { WatchManager, type WatchTaskSpec } from '../core/watch-manager';
import {
    loadWatchTasks,
    saveWatchTasks,
    upsertWatchTask,
    removeWatchTask,
    taskOutDir,
    type WatchTaskConfig,
} from '../storage/watch-task-store';
import { saveJsonConfig } from '../core/json-config';
import { loadBankIntegrateConfig, type BankIntegrateConfig } from '../core/post-processors/bank-integrate-config';
import type {
    Macro,
    MacroCaptures,
    ExtractRow,
    ExtractField,
    RunResult,
    RunMacroOptions,
    PostProcessResult,
    OnPause,
    PauseInfo,
    OnHold,
    HoldInfo,
    HoldDecision,
    BrowserConfig,
    BrowserCookie,
    SessionOptions,
} from '../core/macro-types';

// 目录约定:开发时用项目根;打包后(asar 只读)数据写到用户可写目录 userData
// 注:打包态 userData 文件夹名取自 package.json 的 name=macro-recorder,即 %APPDATA%\macro-recorder
const projectRoot = path.resolve(__dirname, '..', '..');
const dataRoot = app.isPackaged ? app.getPath('userData') : projectRoot;

// bank-integrate 平台专属模板路径:首次生成 bank-integrate.json 时优先拷此模板(见 loadBankIntegrateConfig)。
// 打包态取产物 resources 内平台模板(package.json build.extraResources 已同梱 win/mac 两份),
// 开发态取仓库 config-templates;按 process.platform 选对应一份,故打包体虽两份都在,只用当前平台这份。
const bankTemplateName =
    process.platform === 'darwin' ? 'bank-integrate.mac.json' : 'bank-integrate.win.json';
const bankTemplatePath = app.isPackaged
    ? path.join(process.resourcesPath, bankTemplateName)
    : path.join(projectRoot, 'config-templates', bankTemplateName);

// 注:打包态的环境变量(PLAYWRIGHT_BROWSERS_PATH / MACRO_DATA_DIR)已在 runtime-bootstrap 中
// 于 playwright 初始化前提前设置,此处不再重复设置(dataRoot 与 bootstrap 取值一致)。

const macrosDir = path.join(dataRoot, 'macros');
const exportsDir = path.join(dataRoot, 'exports');
const errorsDir = path.join(dataRoot, 'errors');
const downloadsDir = path.join(dataRoot, 'downloads');
const timelinesDir = path.join(dataRoot, 'timelines'); // 「只记录不修改」支路的请求时间线 JSONL 输出
const dumpsDir = path.join(dataRoot, 'dumps'); // 「请求体落盘」支路的二进制请求体输出(如上传视频落成 mp4)
// list-detail 补抓快照(每项一行 JSONL)。**刻意不进 ensureDirs()**:那里的 mkdirSync 没有 try/catch,
// 而 ensureDirs 在每次 run-macro 开头都跑——只读目录/磁盘满时会让**所有**回放一起抛错失败。
// 改由 resume-store 懒建 + 写失败熔断(同 timeline-recorder/record-body-index 的铁律),
// 顺带让非 list-detail 的宏连这个目录都不会创建。
const resumeDir = path.join(dataRoot, 'resume');
// 旁路监听的变化记录(每次变化一行 JSONL)。同 resumeDir,**刻意不进 ensureDirs()** ——
// 监听是可选功能,不该让没用它的用户也创建这个目录,更不该在只读目录/满盘时拖垮回放;
// 改由 passive-watcher 懒建 + 写失败熔断。
const watchDir = path.join(dataRoot, 'watch');
const examplesDir = path.join(projectRoot, 'examples'); // 只读示例,留在程序目录内

// 运行时配置统一目录:全部 7 个 *.json 收拢到 dataRoot/config/,与运行时输出目录(macros/exports/…)分离,保持根整洁。
// 单一事实来源:所有配置路径都从 configDir 派生;core 层 ai-config 亦对齐(见 ai-extract.getConfigPath)。
const configDir = path.join(dataRoot, 'config');

// 浏览器登录态复用配置 + 默认 profile 目录(profile 是浏览器状态目录,非配置文件,仍留 dataRoot 根)
const browserConfigPath = path.join(configDir, 'browser-config.json');
const defaultProfileDir = path.join(dataRoot, 'browser-profile');

// 录制端请求改写规则:文件路径(默认 enabled=false,不干预录制)
const requestRulesPath = path.join(configDir, 'request-rules.json');

// 回放行为档:文件路径(首次生成含 default/slow-site/anti-bot 三档;default=现状写死值)
const replayProfilePath = path.join(configDir, 'replay-profile.json');

// 事件钩子:文件路径(默认 enabled=false,不显式开则零对外)
const hooksPath = path.join(configDir, 'hooks.json');

// 「配置中心」板块可编辑的运行时配置注册表(单一事实源:configDir 下 7 个 *.json)。
// editor='bank-form' 走应用内可视化表单;'open-only' 仅给「打开文件」入口(复杂/敏感配置外部编辑)。
// name 同时充当白名单键(reveal-config-file 据此查表,防渲染层传任意路径穿越)。
interface EditableConfigDef {
    name: string;
    file: string;
    label: string;
    description: string;
    editor: 'bank-form' | 'open-only';
}
const EDITABLE_CONFIGS: EditableConfigDef[] = [
    {
        name: 'bank-integrate',
        file: 'bank-integrate.json',
        label: '🏦 银行整合工具',
        description: '5 个银行流水/对账工具的可执行文件路径、独立工具面板描述与示例文件名。',
        editor: 'bank-form',
    },
    {
        name: 'browser-config',
        file: 'browser-config.json',
        label: '🔐 登录态复用',
        description: '登录状态复用与反检测开关(也可在「登录状态复用」面板可视化修改)。',
        editor: 'open-only',
    },
    {
        name: 'replay-profile',
        file: 'replay-profile.json',
        label: '🎞️ 回放行为档',
        description: '回放超时/重试/延时/翻页节奏的多档配置。',
        editor: 'open-only',
    },
    {
        name: 'request-rules',
        file: 'request-rules.json',
        label: '🧲 请求拦截规则',
        description: '回放端请求拦截 8 支路(改参/重发/阻断/落盘等),结构复杂,建议对照手册编辑。',
        editor: 'open-only',
    },
    {
        name: 'merge-config',
        file: 'merge-config.json',
        label: '📑 表格合并规则',
        description: '合并后处理的解析规则(按文件名/表名匹配、派生列、输出名)。',
        editor: 'open-only',
    },
    {
        name: 'hooks',
        file: 'hooks.json',
        label: '🪝 事件钩子',
        description: '回放 开始/完成/失败 时触发 webhook/命令/桌面通知等。',
        editor: 'open-only',
    },
    {
        name: 'ai-config',
        file: 'ai-config.json',
        label: '🤖 AI 对接配置',
        description: 'AI 提取/校正的 Gateway 连接与凭据(含密钥,敏感,谨慎编辑)。',
        editor: 'open-only',
    },
];

/** 桌面通知(注入给钩子派发器的 notify 通道);通知失败不致命 */
function showDesktopNotification(title: string, body: string): void {
    try {
        if (Notification.isSupported()) {
            new Notification({ title, body }).show();
        }
    } catch {
        /* 通知失败不致命 */
    }
}

// webview 录制 preload 的绝对路径(与 main.js 同目录)
const webviewPreloadPath = path.join(__dirname, 'webview-preload.js');

let mainWindow: BrowserWindow | null = null;

// 录制 <webview> 的 guest webContents 引用:用于回放前读取其当前页 origin 的 localStorage
// (localStorage 无 session 级 API,只能在页面上下文里读,故经此引用 executeJavaScript)
let recordingWebContents: WebContents | null = null;

// 每次运行宏分配递增 runId,用于隔离不同次运行的「继续」信号,避免串信号/误触发
let runSeq = 0;

/**
 * 补抓快照的文件名主键。
 * 用「宏文件名 + 绝对路径短摘要」而非宏名:宏名会重复(不同目录可以有同叫「订单列表」的宏),
 * 只按名字存会让它们互相污染快照;保留 basename 是为了人能一眼看出属于哪个宏。
 * 宏未保存过(无路径)时退化为宏名,并由调用方日志提示先保存宏。
 */
function resumeKeyFor(macro: Macro, macroPath?: string): string {
    if (macroPath) {
        const base = path.basename(macroPath).replace(/\.json$/i, '');
        const digest = crypto.createHash('sha1').update(macroPath).digest('hex').slice(0, 8);
        return sanitizeFilename(`${base}-${digest}`);
    }
    return sanitizeFilename(macro.name?.trim() || 'unnamed');
}

/** 确保运行时目录存在 */
function ensureDirs(): void {
    for (const dir of [macrosDir, exportsDir, errorsDir, downloadsDir, timelinesDir, dumpsDir, configDir]) {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }
}

function createWindow(): void {
    mainWindow = new BrowserWindow({
        width: 1280,
        height: 860,
        title: '网页宏录制工具',
        // 应用图标(与主页 🐟「二爪鱼」品牌一致);打包态 projectRoot 指向 asar 根,assets 已随包
        icon: path.join(projectRoot, 'assets', 'icon.ico'),
        // 与 index.html body 背景一致,消除窗口首帧白底闪烁
        backgroundColor: '#f3f4f6',
        // 先不显示,等首帧可绘制(ready-to-show)再显示,避免白屏
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: true, // 启用 <webview> 内置浏览器
            sandbox: true,
        },
    });

    // 为内嵌 <webview> 强制注入录制 preload,并关闭其沙箱
    // (沙箱关闭后 preload 才能 require 本地编译产物 selector-generator)
    mainWindow.webContents.on('will-attach-webview', (_event, webPreferences) => {
        webPreferences.preload = webviewPreloadPath;
        webPreferences.nodeIntegration = false;
        webPreferences.contextIsolation = true;
        webPreferences.sandbox = false;
    });

    // 拦截 webview 内的「新标签页」导航(target=_blank / window.open):
    // Electron 默认会丢弃这类弹窗,导致录制时点击「没反应」、新页面操作无从记录。
    // 这里拒绝新建窗口,改为在同一 webview 内打开,保证录制连续(后续操作正常录制)。
    mainWindow.webContents.on('did-attach-webview', (_event, guestContents) => {
        // 持有 guest 引用供回放前读取 localStorage;webview 销毁时置回 null 防失效引用
        recordingWebContents = guestContents;
        // 注:请求拦截模块(改写/重发/响应头/真拦截)现仅在**回放阶段**生效——录制端不再挂 CDP 拦截器,
        // 保证录制时抓到真实、未改动的流量,也不与用户手开的 DevTools 抢占 debugger。
        // 拦截规则(request-rules.json)只在回放时经 buildSessionOptions 下发给 MacroRunner。
        guestContents.once('destroyed', () => {
            if (recordingWebContents === guestContents) {
                recordingWebContents = null;
            }
        });
        // F12 开/关录制页 DevTools:webview 获焦时按键只到达 guest 页,宿主 document 收不到,
        // 故在 guest webContents 层用 before-input-event 拦 F12,保证浏览录制页时也能唤起调试器。
        // 分离窗口(detach)展示——webview 面板与右侧栏共宽较窄,内嵌会挤;detach 独立窗口更好用。
        guestContents.on('before-input-event', (_e, input) => {
            if (input.type === 'keyDown' && input.key === 'F12') {
                if (guestContents.isDevToolsOpened()) {
                    guestContents.closeDevTools();
                    logInfo('已关闭录制页 DevTools。');
                } else {
                    guestContents.openDevTools({ mode: 'detach' });
                    logInfo('已打开录制页 DevTools(F12 再次可关闭)。');
                }
            }
        });
        guestContents.setWindowOpenHandler(({ url }) => {
            if (url && url !== 'about:blank') {
                void guestContents.loadURL(url);
            }
            return { action: 'deny' };
        });
    });

    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

    // 首帧可绘制后再显示窗口,避免「先白屏后跳出界面」
    mainWindow.once('ready-to-show', () => {
        mainWindow?.show();
    });

    mainWindow.webContents.on('did-finish-load', () => {
        if (mainWindow) {
            setLogSink(mainWindow.webContents);
            logInfo('应用已启动,可在地址栏输入网址并打开网页。');
        }
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

/** 注册所有 IPC 处理器 */
function registerIpc(): void {
    ipcMain.handle('get-webview-preload-path', () => webviewPreloadPath);

    ipcMain.handle(
        'save-macro',
        async (_e, macro: Macro, captures?: MacroCaptures | null): Promise<string | null> => {
            const safeName = (macro.name || 'macro').replace(/[\\/:*?"<>|]/g, '_');
            const result = await dialog.showSaveDialog(mainWindow!, {
                title: '保存宏',
                defaultPath: path.join(macrosDir, `${safeName}.json`),
                filters: [{ name: 'JSON 宏文件', extensions: ['json'] }],
            });
            if (result.canceled || !result.filePath) {
                logInfo('已取消保存宏。');
                return null;
            }
            const saved = await saveMacro(macro, result.filePath);
            // 旁车上下文(离线 AI 校正用):有则写、无则清旧旁车。失败不致命
            try {
                await saveMacroCaptures(saved, captures);
            } catch (err) {
                logError(`保存选择器上下文旁车失败(不影响宏):${(err as Error).message}`);
            }
            logInfo(`宏已保存:${saved}`);
            return saved;
        }
    );

    ipcMain.handle(
        'load-macro',
        async (): Promise<{ macro: Macro; captures: MacroCaptures | null; filePath: string } | null> => {
            const result = await dialog.showOpenDialog(mainWindow!, {
                title: '加载宏',
                defaultPath: fs.existsSync(examplesDir) ? examplesDir : macrosDir,
                properties: ['openFile'],
                filters: [{ name: 'JSON 宏文件', extensions: ['json'] }],
            });
            if (result.canceled || result.filePaths.length === 0) {
                logInfo('已取消加载宏。');
                return null;
            }
            try {
                const filePath = result.filePaths[0];
                const macro = await loadMacro(filePath);
                const captures = await loadMacroCaptures(filePath);
                logInfo(
                    `宏已加载:${filePath}(${macro.steps.length} 个步骤` +
                        (captures ? `,含选择器上下文旁车` : '') +
                        `)`
                );
                // 回传 filePath:渲染进程据此追踪当前宏文件,做实时自动保存(宏 + 旁车)
                return { macro, captures, filePath };
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                logError(`加载宏失败:${message}`);
                throw err;
            }
        }
    );

    // 静默持久化宏 + 旁车到指定路径(不弹对话框):供渲染进程「自动保存」调用。
    // 与 save-macro 的区别是不弹保存对话框、直接写入 filePath(由 load / 首次手动保存建立的当前路径)。
    ipcMain.handle(
        'persist-macro',
        async (_e, macro: Macro, captures: MacroCaptures | null, filePath: string): Promise<string | null> => {
            if (!filePath || typeof filePath !== 'string') {
                return null;
            }
            const saved = await saveMacro(macro, filePath);
            // 旁车上下文(离线 AI 校正用):有则写、无则清旧旁车。失败不致命
            try {
                await saveMacroCaptures(saved, captures);
            } catch (err) {
                logError(`自动保存选择器上下文旁车失败(不影响宏):${(err as Error).message}`);
            }
            return saved;
        }
    );

    // 列出 macros/ 目录下所有宏摘要(驱动渲染进程的宏库面板)
    ipcMain.handle('list-macros', async () => {
        ensureDirs();
        return listMacros(macrosDir);
    });

    // 用系统文件管理器打开默认加载宏的目录(宏库面板「打开文件夹」)
    ipcMain.handle('open-macros-dir', async () => {
        ensureDirs();
        return shell.openPath(macrosDir);
    });

    // 按路径读取宏(无对话框):语义同 load-macro 但不弹框,供宏库面板「打开」/「后台运行」取宏对象
    ipcMain.handle(
        'read-macro',
        async (_e, filePath: string): Promise<{ macro: Macro; captures: MacroCaptures | null; filePath: string } | null> => {
            if (!filePath || typeof filePath !== 'string') {
                return null;
            }
            try {
                const macro = await loadMacro(filePath);
                const captures = await loadMacroCaptures(filePath);
                return { macro, captures, filePath };
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                logError(`读取宏失败:${message}`);
                return null;
            }
        }
    );

    ipcMain.handle('run-macro', async (e, macro: Macro, options?: RunMacroOptions): Promise<RunResult> => {
        const runId = ++runSeq;
        const wc = e.sender;
        // 本次运行注册的 resume 监听器,finally 统一移除,防泄漏/串信号
        const listeners: Array<() => void> = [];

        // 人工介入暂停回调:通知渲染进程弹模态框,并等待匹配 runId 的「继续」信号
        const onPause: OnPause = (info: PauseInfo) =>
            new Promise<void>((resolve, reject) => {
                const resumeListener = (_ev: unknown, id: number): void => {
                    if (id !== runId) {
                        return; // 非本次运行的信号,忽略
                    }
                    ipcMain.removeListener('resume-macro', resumeListener);
                    resolve();
                };
                const destroyedListener = (): void => {
                    ipcMain.removeListener('resume-macro', resumeListener);
                    reject(new Error('回放暂停期间窗口被关闭,回放中断。'));
                };
                ipcMain.on('resume-macro', resumeListener);
                wc.once('destroyed', destroyedListener);
                listeners.push(() => {
                    ipcMain.removeListener('resume-macro', resumeListener);
                    wc.removeListener('destroyed', destroyedListener);
                });
                // 通知渲染进程:回放已暂停,显示模态框
                if (!wc.isDestroyed()) {
                    wc.send('macro-paused', { runId, ...info });
                }
            });

        // 被挂起请求(blocks 的 mode:'hold')的人工放行回调:每个挂起请求分配 holdId,pendingHolds 存其 resolve。
        // 与 onPause 同构(await promise 直到 UI 信号),但按 holdId 隔离以支持同时挂起多条请求。
        const pendingHolds = new Map<number, (d: HoldDecision) => void>();
        let holdSeq = 0;
        const onHold: OnHold = (info: HoldInfo) =>
            new Promise<HoldDecision>((resolve) => {
                const holdId = ++holdSeq;
                pendingHolds.set(holdId, resolve);
                if (!wc.isDestroyed()) {
                    wc.send('request-held', { runId, holdId, ...info });
                }
            });
        // 人工处置信号:continue=放行 / abort=丢弃;按 runId + holdId 双重隔离,防跨运行/跨请求串信号
        const decideHold = (holdId: number, decision: HoldDecision): void => {
            const resolve = pendingHolds.get(holdId);
            if (resolve) {
                pendingHolds.delete(holdId);
                resolve(decision);
            }
        };
        const continueReqListener = (_ev: unknown, p: { runId: number; holdId: number }): void => {
            if (p && p.runId === runId) {
                decideHold(p.holdId, 'continue');
            }
        };
        const abortReqListener = (_ev: unknown, p: { runId: number; holdId: number }): void => {
            if (p && p.runId === runId) {
                decideHold(p.holdId, 'abort');
            }
        };
        ipcMain.on('continue-request', continueReqListener);
        ipcMain.on('abort-request', abortReqListener);
        listeners.push(() => {
            ipcMain.removeListener('continue-request', continueReqListener);
            ipcMain.removeListener('abort-request', abortReqListener);
            // 运行结束/窗口关闭:未决挂起请求统一 abort(避免 route handler 永久 await + promise 泄漏),
            // 并通知渲染进程清空「被拦截请求」列表。
            for (const resolve of pendingHolds.values()) {
                resolve('abort');
            }
            pendingHolds.clear();
            if (!wc.isDestroyed()) {
                wc.send('request-holds-cleared', { runId });
            }
        });

        // 运行前组装会话选项:持久化目录 + 录制 cookie 注入(均按 browser-config.json 开关)
        ensureDirs();
        const sessionOptions = await buildSessionOptions();
        const runner = new MacroRunner(
            errorsDir,
            undefined,
            onPause,
            sessionOptions,
            downloadsDir,
            timelinesDir,
            dumpsDir
        );
        // 注入挂起放行回调(setter 而非构造入参,避免动构造签名)
        runner.setOnHold(onHold);

        // 补抓快照:仅 list-detail 且有 detailFields 时才建(否则 createResumeStore 返回 null、彻底不接线)。
        // 「写恒开、读按开关」——不勾补抓也照样落快照,否则「第一次跑完才想到要补抓」就永远补不了。
        const resumeStore = createResumeStore({
            dir: resumeDir,
            key: resumeKeyFor(macro, options?.macroPath),
            config: macro.extract,
            reuse: options?.resume === true,
            macroName: macro.name,
            macroPath: options?.macroPath,
        });
        if (resumeStore) {
            runner.setResume(resumeStore);
            logInfo(
                `补抓快照:${resumeStore.reuseEnabled ? '已开启复用(跳过上次已抓成功的详情项)' : '仅记录(未勾选补抓,本次全量抓取)'};文件 ${resumeStore.file}`
            );
            if (!options?.macroPath) {
                logInfo('提示:当前宏尚未保存到文件,快照按宏名定位;建议先保存宏,避免同名宏共用快照。');
            }
        }

        // 「停止回放」信号:匹配 runId 时调用 runner.cancel() 主动中止(与 resume 同一 runId 隔离机制)
        const stopListener = (_ev: unknown, id: number): void => {
            if (id !== runId) {
                return; // 非本次运行的信号,忽略
            }
            runner.cancel();
        };
        ipcMain.on('stop-macro', stopListener);
        listeners.push(() => ipcMain.removeListener('stop-macro', stopListener));

        // 运行期热更新:盯 request-rules.json,改动即把最新规则(改写 + 记录)推给正在跑的 runner,
        // 让回放中途也能开关拦截/记录(复刻录制端 RequestInterceptor 的 fs.watchFile 热更新)。
        const rulesWatcher = (): void => runner.updateRequestRules(loadRequestRules(requestRulesPath));
        try {
            fs.watchFile(requestRulesPath, { interval: 1000 }, rulesWatcher);
        } catch {
            /* 监听失败不致命,仅失去回放期热更新 */
        }
        listeners.push(() => {
            try {
                fs.unwatchFile(requestRulesPath, rulesWatcher);
            } catch {
                /* 忽略 */
            }
        });

        // 通知渲染进程:本次运行已开始(带 runId),供其「停止回放」按钮回传对应 runId
        if (!wc.isDestroyed()) {
            wc.send('macro-run-started', { runId });
        }

        // 事件钩子:本次运行读一次配置(next-run 生效),各阶段 fire-and-forget 派发对外动作
        const hooks = loadHooksConfig(hooksPath);
        const hookDeps = { notify: showDesktopNotification, dataRoot };
        const macroName = macro.name || '(未命名宏)';
        const startedAt = new Date().toISOString();
        const startMs = Date.now();
        void dispatchHooks(hooks, 'on-start', { macroName, status: 'started', startedAt, dataRoot }, hookDeps);

        try {
            const result = await runner.run(macro);
            // 补抓统计:**成功/失败/被停止都要打**——「已抓的项已存进快照、勾补抓可续上」这条退路
            // 恰恰在失败与中途停止时最该被用户看到(此时既无 Excel 也无弹窗,否则会以为白跑了)。
            if (resumeStore) {
                logInfo(resumeStore.summary());
            }
            if (result.ok && result.downloads && result.downloads.length > 0) {
                logInfo(`已下载 ${result.downloads.length} 个文件到:${downloadsDir}`);
            }
            // 回放成功且配置了后处理器时执行(如 list-action 下载后合并 zip 内 excel)
            if (result.ok && macro.postProcess && macro.postProcess.length > 0) {
                const fields = collectExtractFields(macro.extract);
                const postProcessed = await runPostProcessors(macro.postProcess, {
                    downloads: result.downloads ?? [],
                    downloadDir: downloadsDir,
                    exportsDir,
                    stamp: timestamp(),
                    dataRoot,
                    configDir,
                    bankTemplatePath,
                    // 数据行 + 列规格 + 宏名:供 export-rows-excel 等「导出数据」型后处理器
                    rows: result.rows ?? [],
                    columns: fields.length > 0 ? fieldsToColumnSpecs(fields) : undefined,
                    macroName: macro.name,
                });
                result.postProcessed = postProcessed;
            }
            // 在文件管理器中定位:优先定位后处理产物,否则定位首个下载文件
            const producedFile = result.postProcessed?.filter((r) => r.output).pop()?.output;
            if (producedFile) {
                shell.showItemInFolder(producedFile);
            } else if (result.downloads && result.downloads.length > 0) {
                shell.showItemInFolder(result.downloads[0]);
            }
            // 事件钩子:成功→on-complete;失败(非用户主动停止)→on-failure(带结构化 error 详情)
            if (result.ok) {
                const outputs = (result.postProcessed ?? [])
                    .map((r) => r.output)
                    .filter((o): o is string => !!o);
                void dispatchHooks(
                    hooks,
                    'on-complete',
                    {
                        macroName,
                        status: 'success',
                        rowCount: result.rows?.length ?? 0,
                        elapsedMs: Date.now() - startMs,
                        startedAt,
                        finishedAt: new Date().toISOString(),
                        dataRoot,
                        downloads: result.downloads ?? [],
                        outputs,
                    },
                    hookDeps
                );
            } else if (!result.cancelled) {
                void dispatchHooks(
                    hooks,
                    'on-failure',
                    {
                        macroName,
                        status: 'failure',
                        elapsedMs: Date.now() - startMs,
                        startedAt,
                        finishedAt: new Date().toISOString(),
                        dataRoot,
                        error: result.error,
                    },
                    hookDeps
                );
            }
            return result;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logError(`运行宏时发生未捕获错误:${message}`);
            // 事件钩子:未捕获异常也视为失败,派发 on-failure
            void dispatchHooks(
                hooks,
                'on-failure',
                {
                    macroName,
                    status: 'failure',
                    elapsedMs: Date.now() - startMs,
                    startedAt,
                    finishedAt: new Date().toISOString(),
                    dataRoot,
                    error: { stepIndex: -1, stepType: 'goto', message },
                },
                hookDeps
            );
            return { ok: false, error: { stepIndex: -1, stepType: 'goto', message } };
        } finally {
            // 清理本次运行注册的所有监听器(单窗单跑场景已足够;并发多窗需按窗口隔离)
            for (const off of listeners) {
                off();
            }
        }
    });

    ipcMain.handle(
        'export-excel',
        async (_e, rows: ExtractRow[], fields?: ExtractField[]): Promise<string | null> => {
            ensureDirs();
            // 弹出保存对话框,默认目录 exports/、默认名 result-时间戳.xlsx
            const result = await dialog.showSaveDialog(mainWindow!, {
                title: '导出 Excel',
                defaultPath: path.join(exportsDir, `result-${timestamp()}.xlsx`),
                filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }],
            });
            if (result.canceled || !result.filePath) {
                logInfo('已取消导出 Excel。');
                return null;
            }
            // 传入当前宏的字段定义时,按 label/order/hidden/格式 出表;否则退回历史行为(行 key 并集)
            const columns =
                Array.isArray(fields) && fields.length > 0 ? fieldsToColumnSpecs(fields) : undefined;
            const saved = await exportToExcel(rows ?? [], result.filePath, columns);
            logInfo(`Excel 已导出:${saved}`);
            shell.showItemInFolder(saved); // 打开所在文件夹并高亮该文件
            return saved;
        }
    );

    // ── 旁路监听(多任务) ──────────────────────────────────────────────
    // 由 WatchManager 统一承载:同一台浏览器只连一条连接、窗口按轮租用、并发有上限 ——
    // 盯五个页面不等于在用户的浏览器里常驻五扇窗(这个功能的全部价值就在于不打扰)。
    // 老的三个频道(watch-start / watch-stop / watch-status)语义一字未改,
    // 固定映射到任务 id `default`,「只盯一个页面」的老用法照旧成立。
    const watchManager = new WatchManager();
    /** 单任务老频道占用的任务 id */
    const DEFAULT_WATCH_TASK = 'default';
    /** 任务表(dataRoot/config/watch-tasks.json) */
    const watchTasksPath = path.join(configDir, 'watch-tasks.json');

    /** 从没跑过的任务给 UI 一个同形空状态,免得渲染层到处判 null */
    const blankWatchStatus = (): WatchStatus => ({
        running: false,
        rounds: 0,
        changes: 0,
        consecutiveErrors: 0,
        lastError: null,
        lastRowCount: 0,
        consecutiveEmpty: 0,
    });

    const watchStatusOf = (id: string): WatchStatus => watchManager.status(id) ?? blankWatchStatus();

    /** 启动监听的入参(与 preload 的 WatchStartInput 同形) */
    interface WatchStartOptions {
        url: string;
        extract: WatchOptions['extract'];
        intervalMs: number;
        refresh?: WatchOptions['refresh'];
        /** 两轮之间允不允许把监听窗口收走(不填时按 refresh 推) */
        allowRecycle?: boolean;
        external: WatchOptions['external'];
        /** 下载捕获的地址通配;留空 = 不碰下载 */
        downloadPattern?: string;
        /** 行键字段名;留空 = 退化成整行内容哈希,只认得出增删 */
        rowKey?: string;
    }

    /**
     * 组装一个监听任务。
     *
     * **每个任务一间自己的输出目录**(`watch/<任务id>/`):记录混在一起分不清是谁采的,
     * 下载更会因为跨任务重名去重而互相顶掉。下载目录同样钉死在任务目录内、不让用户填 ——
     * 填错路径是穿越与误写的第一来源,而面板上本来就有「打开目录」。
     */
    const buildWatchSpec = (
        id: string,
        opts: WatchStartOptions,
        sender: WebContents
    ): WatchTaskSpec => {
        const base = taskOutDir(watchDir, id);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        // 推送统一走这里:每条都带 taskId(多任务下 UI 得知道这行事件是谁的)与当前状态
        const push = (payload: Record<string, unknown>): void => {
            if (!sender.isDestroyed()) {
                sender.send('watch-update', { taskId: id, status: watchStatusOf(id), ...payload });
            }
        };
        return {
            id,
            external: opts.external,
            url: opts.url,
            extract: opts.extract,
            intervalMs: opts.intervalMs,
            refresh: opts.refresh,
            allowRecycle: opts.allowRecycle,
            rowKey: opts.rowKey,
            outFile: path.join(base, `watch-${stamp}.jsonl`),
            download: opts.downloadPattern?.trim()
                ? { urlPattern: opts.downloadPattern.trim(), dir: path.join(base, 'downloads') }
                : undefined,
            // 每轮都推:UI 要能看出「还活着」,而不只是「变了才有反应」
            onSnapshot: (info) =>
                push({
                    kind: info.changed ? 'change' : 'tick',
                    at: info.at,
                    rows: info.rows,
                    // 「什么也没采到」必须让 UI 说得和正常轮次不一样,否则静默失败看起来一切安好
                    empty: info.empty,
                }),
            onDownload: (info) =>
                push({
                    kind: 'download',
                    at: info.at,
                    message: `已捕获下载 ${path.basename(info.file)}(${info.bytes} 字节)`,
                }),
            onError: (message) => push({ kind: 'error', at: new Date().toISOString(), message }),
        };
    };

    /** 起一个任务。失败返回中文原因而不抛 —— 面板要当场把「下一步怎么做」说清楚 */
    const startWatchTask = async (
        id: string,
        opts: WatchStartOptions,
        sender: WebContents
    ): Promise<{ ok: boolean; error?: string }> => {
        try {
            await watchManager.start(buildWatchSpec(id, opts, sender));
            return { ok: true };
        } catch (err) {
            // manager.start 内部已回滚,这里再补一次停(幂等):
            // 绝不能在用户的浏览器里留下半开的监听窗口。
            await watchManager.stop(id).catch(() => undefined);
            const message = err instanceof Error ? err.message : String(err);
            logError(`旁路监听:任务「${id}」启动失败:${message}`);
            return { ok: false, error: message };
        }
    };

    /** 任务表里的一条 → 启动入参 */
    const optionsOfTask = (t: WatchTaskConfig): WatchStartOptions => ({
        url: t.url,
        extract: t.extract as WatchOptions['extract'],
        intervalMs: Math.max(1, t.intervalSec) * 1000,
        refresh: t.refresh,
        allowRecycle: t.allowRecycle,
        rowKey: t.rowKey,
        downloadPattern: t.downloadPattern,
        external: {
            provider: t.provider,
            apiBase: '', // 留空 = 自动探测 AdsPower 真实端口
            profileId: t.profileId,
            apiKey: '',
            endpoint: t.endpoint,
            closeOnFinish: false, // 接管型 provider 恒不关闭;写死 false 只为语义清楚
        } as WatchOptions['external'],
    });

    ipcMain.handle(
        'watch-start',
        async (e, opts: WatchStartOptions): Promise<{ ok: boolean; error?: string }> => {
            if (watchManager.isRunning(DEFAULT_WATCH_TASK)) {
                return { ok: false, error: '已有一个监听任务在运行,请先停止它。' };
            }
            return startWatchTask(DEFAULT_WATCH_TASK, opts, e.sender);
        }
    );

    ipcMain.handle('watch-stop', async (): Promise<{ ok: boolean }> => {
        await watchManager.stop(DEFAULT_WATCH_TASK).catch(() => undefined);
        return { ok: true }; // 幂等:没在跑也算停住了
    });

    ipcMain.handle('watch-status', (): WatchStatus | null => {
        // 跑过又停了(比如用户手动关掉了监听窗口)时给最后一次快照,而不是抹成一片空白
        return watchManager.status(DEFAULT_WATCH_TASK);
    });

    ipcMain.handle('open-watch-dir', async (): Promise<string> => {
        fs.mkdirSync(watchDir, { recursive: true });
        await shell.openPath(watchDir);
        return watchDir;
    });

    // ── 任务表的增删改查与逐条起停 ─────────────────────────────────────
    // 任务落盘的理由很简单:监听是长跑活,配好三五个盯着的页面之后,重启程序不该让人从头再填。

    ipcMain.handle(
        'watch-tasks-list',
        (): { tasks: WatchTaskConfig[]; statuses: Array<{ id: string; status: WatchStatus }> } => {
            return { tasks: loadWatchTasks(watchTasksPath).tasks, statuses: watchManager.list() };
        }
    );

    ipcMain.handle(
        'watch-task-save',
        (_e, task: WatchTaskConfig): { tasks: WatchTaskConfig[] } => {
            const next = upsertWatchTask(loadWatchTasks(watchTasksPath), task);
            saveWatchTasks(watchTasksPath, next);
            return { tasks: next.tasks };
        }
    );

    ipcMain.handle(
        'watch-task-delete',
        async (_e, id: string): Promise<{ tasks: WatchTaskConfig[] }> => {
            // 删之前先停:留着一个跑着的任务却没有它的配置,面板上就成了关不掉的幽灵
            await watchManager.stop(id).catch(() => undefined);
            const next = removeWatchTask(loadWatchTasks(watchTasksPath), id);
            saveWatchTasks(watchTasksPath, next);
            return { tasks: next.tasks };
        }
    );

    ipcMain.handle(
        'watch-task-start',
        async (e, id: string): Promise<{ ok: boolean; error?: string }> => {
            const task = loadWatchTasks(watchTasksPath).tasks.find((t) => t.id === id);
            if (!task) {
                return { ok: false, error: `任务「${id}」不在任务表里(可能刚被删掉)。` };
            }
            if (watchManager.isRunning(id)) {
                return { ok: false, error: `任务「${id}」已经在运行中。` };
            }
            if (!task.url.trim()) {
                return { ok: false, error: `任务「${id}」没填要监听的网址。` };
            }
            if (!task.extract) {
                return { ok: false, error: `任务「${id}」没配采集规则,监听会采不到任何东西。` };
            }
            return startWatchTask(id, optionsOfTask(task), e.sender);
        }
    );

    ipcMain.handle('watch-task-stop', async (_e, id: string): Promise<{ ok: boolean }> => {
        await watchManager.stop(id).catch(() => undefined);
        return { ok: true };
    });

    /** 一键启动任务表里所有勾了「随全部启动」的任务;逐条报结果,一条失败不影响其余 */
    ipcMain.handle(
        'watch-tasks-start-all',
        async (e): Promise<Array<{ id: string; ok: boolean; error?: string }>> => {
            const tasks = loadWatchTasks(watchTasksPath).tasks.filter(
                (t) => t.enabled && t.url.trim() && t.extract && !watchManager.isRunning(t.id)
            );
            const results: Array<{ id: string; ok: boolean; error?: string }> = [];
            for (const t of tasks) {
                // 串行起:每条都要连浏览器/开窗,并发起会在用户眼前同时弹一排窗口
                const r = await startWatchTask(t.id, optionsOfTask(t), e.sender);
                results.push({ id: t.id, ...r });
            }
            return results;
        }
    );

    ipcMain.handle('watch-stop-all', async (): Promise<{ ok: boolean }> => {
        await watchManager.stopAll().catch(() => undefined);
        return { ok: true };
    });

    // 退出前把监听窗口收干净。连接一断,我们开出来的窗**会留在用户的浏览器里** ——
    // 单任务时是一扇空白窗,多任务时就是一排,而用户根本不知道那是谁开的。
    // 所以拦一次退出、收完再退;收尾最多等 3 秒,卡住也绝不把程序留在退不掉的状态。
    let watchClosing = false;
    app.on('before-quit', (e) => {
        if (watchClosing || watchManager.runningIds().length === 0) {
            return;
        }
        watchClosing = true;
        e.preventDefault();
        logInfo('旁路监听:程序退出中,正在关掉监听窗口…');
        const guard = new Promise<void>((resolve) => setTimeout(resolve, 3000));
        void Promise.race([watchManager.stopAll().catch(() => undefined), guard]).then(() =>
            app.quit()
        );
    });

    // 列出可用后处理器插件(驱动渲染进程的可选插件列表)。
    // 银行整合工具的 description/examples 支持经 bank-integrate.json 各 mode 可选覆盖(缺省用内置文案)。
    ipcMain.handle('list-plugins', () => {
        return applyBankConfigToManifests(
            listPostProcessors(),
            path.join(configDir, 'bank-integrate.json'),
            bankTemplatePath
        );
    });

    // 直接运行某插件:弹文件多选(zip/csv/xls/xlsx,默认定位 downloads/),对所选文件直接跑后处理,不回放宏。
    // outputDir:独立工具板块「选择输出目录」传入的产物落地目录(空/失效则回退默认 exports);附加处理板块传 undefined。
    ipcMain.handle(
        'run-plugin',
        async (_e, type: string, outputDir?: string): Promise<{ canceled?: boolean; results?: PostProcessResult[] }> => {
            ensureDirs();
            // 「直接运行」通道服务两类:附加处理(合并)与独立工具(银行整合/对账,代号2 需 pdf),
            // 故文案中性化、过滤器取并集(补 pdf),保留「所有文件」兜底。
            const pick = await dialog.showOpenDialog(mainWindow!, {
                title: '选择要处理的文件(可多选 zip / csv / xls / xlsx / pdf)',
                defaultPath: downloadsDir,
                properties: ['openFile', 'multiSelections'],
                filters: [
                    { name: '支持的文件', extensions: ['zip', 'csv', 'xls', 'xlsx', 'xlsm', 'pdf'] },
                    { name: '所有文件', extensions: ['*'] },
                ],
            });
            if (pick.canceled || pick.filePaths.length === 0) {
                logInfo('已取消直接运行插件。');
                return { canceled: true };
            }
            const files = pick.filePaths;
            // 解析有效输出目录:把 renderer 传值当不可信输入——非空且确为已存在目录才用,否则回退默认 exports
            let effectiveExports = exportsDir;
            if (outputDir && outputDir.trim()) {
                try {
                    if (fs.statSync(outputDir).isDirectory()) {
                        effectiveExports = outputDir;
                    } else {
                        logInfo(`指定输出目录不是目录,回退默认导出目录:${outputDir}`);
                    }
                } catch {
                    logInfo(`指定输出目录不存在,回退默认导出目录:${outputDir}`);
                }
            }
            logInfo(`直接运行插件 ${type}:已选 ${files.length} 个文件,输出目录 → ${effectiveExports}。`);
            const results = await runPostProcessors([{ type }], {
                downloads: files,
                downloadDir: path.dirname(files[0]),
                exportsDir: effectiveExports,
                stamp: timestamp(),
                dataRoot,
                configDir,
                bankTemplatePath,
            });
            const out = results.filter((r) => r.output).pop()?.output;
            if (out) {
                shell.showItemInFolder(out);
            }
            return { results };
        }
    );

    // 弹目录对话框选择独立工具输出目录,返回所选路径或 null(取消)
    ipcMain.handle('choose-output-dir', async (): Promise<string | null> => {
        ensureDirs();
        const result = await dialog.showOpenDialog(mainWindow!, {
            title: '选择整合/对账结果输出目录',
            defaultPath: exportsDir,
            properties: ['openDirectory', 'createDirectory'],
        });
        if (result.canceled || result.filePaths.length === 0) {
            return null;
        }
        return result.filePaths[0];
    });

    // 用系统文件管理器打开独立工具输出目录(空/失效则打开默认 exports)
    ipcMain.handle('open-output-dir', async (_e, dir?: string): Promise<string> => {
        ensureDirs();
        let target = exportsDir;
        if (dir && dir.trim()) {
            try {
                if (fs.statSync(dir).isDirectory()) {
                    target = dir;
                }
            } catch {
                /* 失效则回退默认 exports */
            }
        }
        return shell.openPath(target);
    });

    // 只读返回默认导出目录绝对路径,供渲染进程未设自定义目录时显示真实路径
    ipcMain.handle('get-exports-dir', (): string => {
        return exportsDir;
    });

    // ===== 配置中心:可视化编辑运行时配置(新板块) =====
    // 列出可编辑配置 + 各自是否已生成(驱动配置中心列表)
    ipcMain.handle('list-config-files', () => {
        return EDITABLE_CONFIGS.map((c) => ({
            name: c.name,
            label: c.label,
            description: c.description,
            editor: c.editor,
            exists: fs.existsSync(path.join(configDir, c.file)),
        }));
    });

    // 读取 bank-integrate 配置(顺带首次生成 + 逐字段归一),供表单预填
    ipcMain.handle('read-bank-integrate-config', (): BankIntegrateConfig => {
        return loadBankIntegrateConfig(path.join(configDir, 'bank-integrate.json'), bankTemplatePath);
    });

    // 保存 bank-integrate 配置(表单 → JSON,4 空格写回);轻校验,失败返回错误不抛
    ipcMain.handle(
        'save-bank-integrate-config',
        (_e, cfg: unknown): { ok: boolean; error?: string } => {
            try {
                if (!cfg || typeof cfg !== 'object') {
                    return { ok: false, error: '配置格式无效(非对象)。' };
                }
                const c = cfg as Partial<BankIntegrateConfig>;
                if (!c.modes || typeof c.modes !== 'object' || Array.isArray(c.modes)) {
                    return { ok: false, error: '配置缺少有效的 modes 字段。' };
                }
                const out: BankIntegrateConfig = {
                    timeoutMs:
                        typeof c.timeoutMs === 'number' && c.timeoutMs > 0 ? c.timeoutMs : 300000,
                    modes: c.modes as BankIntegrateConfig['modes'],
                };
                ensureDirs();
                saveJsonConfig(path.join(configDir, 'bank-integrate.json'), out);
                logInfo('已保存 银行整合(bank-integrate)配置。');
                return { ok: true };
            } catch (e) {
                const msg = (e as Error).message;
                logError('保存 银行整合 配置失败:' + msg);
                return { ok: false, error: msg };
            }
        }
    );

    // 在系统文件管理器中定位某配置文件(未生成则打开 config 目录兜底);name 走白名单防穿越
    ipcMain.handle('reveal-config-file', async (_e, name: string): Promise<void> => {
        ensureDirs();
        const def = EDITABLE_CONFIGS.find((c) => c.name === name);
        if (!def) {
            logError('打开配置文件:未知配置 ' + name);
            await shell.openPath(configDir);
            return;
        }
        const full = path.join(configDir, def.file);
        if (fs.existsSync(full)) {
            shell.showItemInFolder(full);
        } else {
            logInfo(`配置 ${def.file} 尚未生成,已打开配置目录。`);
            await shell.openPath(configDir);
        }
    });

    // 用系统文件管理器打开 config 配置目录
    ipcMain.handle('open-config-dir', async (): Promise<string> => {
        ensureDirs();
        return shell.openPath(configDir);
    });

    // 弹文件对话框选可执行文件(win 过滤 .exe),返回路径或 null(取消)——供 bank 表单选 exe
    ipcMain.handle('choose-executable-file', async (): Promise<string | null> => {
        const filters =
            process.platform === 'win32'
                ? [
                      { name: '可执行文件', extensions: ['exe'] },
                      { name: '所有文件', extensions: ['*'] },
                  ]
                : [{ name: '所有文件', extensions: ['*'] }];
        const result = await dialog.showOpenDialog(mainWindow!, {
            title: '选择整合工具可执行文件',
            properties: ['openFile'],
            filters,
        });
        if (result.canceled || result.filePaths.length === 0) {
            return null;
        }
        return result.filePaths[0];
    });

    // 列出 AI 配置档(供渲染进程下拉选择)
    ipcMain.handle('ai-list-profiles', async () => {
        return listProfiles();
    });

    // 上传 ai-config.json:弹打开对话框选文件 → 校验格式 → 通过则覆盖生效
    ipcMain.handle('import-ai-config', async () => {
        const result = await dialog.showOpenDialog(mainWindow!, {
            title: '选择 ai-config.json 文件',
            defaultPath: getConfigPath(),
            properties: ['openFile'],
            filters: [{ name: 'JSON 配置文件', extensions: ['json'] }],
        });
        if (result.canceled || result.filePaths.length === 0) {
            return { ok: false, canceled: true };
        }
        const r = importAiConfig(result.filePaths[0]);
        if (r.ok) {
            logInfo(`ai-config.json 已导入并生效:${result.filePaths[0]}(共 ${r.profileCount} 个配置档)`);
        } else {
            logError(`导入 ai-config.json 失败:${r.error}`);
        }
        return r;
    });

    // 调用 AI 生成提取规则
    ipcMain.handle('ai-generate-extract', async (_e, input: GenerateInput) => {
        const reqText = (input?.requirement || '').trim() || '(未填写需求)';
        logInfo(`AI 提取:配置档=${input?.profileId ?? '默认'},目标模式=${input?.mode ?? '未指定'},需求=「${reqText}」,正在请求……`);
        const result = await generateExtract(input);
        // 后端名 + runtime 会话 id 一并打出:一眼看出走的哪条路、去哪查会话轨迹
        const trace = `${result.backend ?? '?'}${result.sessionId ? `,会话 ${result.sessionId}` : ''}`;
        if (result.ok) {
            logInfo(`AI 提取成功(${result.profileLabel},后端 ${trace},耗时 ${result.elapsedMs}ms),已生成规则。`);
        } else {
            logError(
                `AI 提取失败(${result.profileLabel || input?.profileId || '未知'},后端 ${trace}):${result.error}`
            );
        }
        return result;
    });

    // 调用 AI 校正单个步骤的脆弱选择器(renderer 已在真实 webview 定位元素、取上下文)
    ipcMain.handle('ai-fix-selector', async (_e, input: FixSelectorInput) => {
        logInfo(`AI 校正选择器:配置档=${input?.profileId ?? 'selector-fix'},当前=「${input?.current ?? ''}」,正在请求……`);
        const result = await fixSelector(input);
        const trace = `${result.backend ?? '?'}${result.sessionId ? `,会话 ${result.sessionId}` : ''}`;
        if (result.ok) {
            logInfo(
                `AI 校正选择器成功(${result.profileLabel},后端 ${trace},耗时 ${result.elapsedMs}ms):${result.selector}`
            );
        } else {
            logError(
                `AI 校正选择器失败(${result.profileLabel || input?.profileId || 'selector-fix'},后端 ${trace}):${result.error}`
            );
        }
        return result;
    });

    // 读取浏览器登录态复用配置(供渲染层回填面板)
    ipcMain.handle('get-browser-config', (): BrowserConfig => {
        return loadBrowserConfig(browserConfigPath, defaultProfileDir);
    });

    // 更新配置(渲染层传 patch,合并后写回并返回最新)
    ipcMain.handle('set-browser-config', (_e, patch: Partial<BrowserConfig>): BrowserConfig => {
        const current = loadBrowserConfig(browserConfigPath, defaultProfileDir);
        const next: BrowserConfig = { ...current, ...(patch ?? {}) };
        saveBrowserConfig(browserConfigPath, next);
        logInfo(
            `浏览器登录态配置已更新:持久化=${next.persistProfile ? '开' : '关'}、` +
                `注入录制登录=${next.injectRecordingSession ? '开' : '关'}、` +
                `本机 Chrome 内核=${next.useSystemChrome ? '开' : '关'}、目录=${next.userDataDir}`
        );
        return next;
    });

    // 回放行为档:列出所有档名 + 当前生效档(驱动渲染层下拉)
    ipcMain.handle('get-replay-profiles', (): { names: string[]; active: string } => {
        const cfg = loadReplayProfile(replayProfilePath);
        return { names: Object.keys(cfg.profiles), active: cfg.activeProfile };
    });

    // 回放行为档:切换当前生效档(next-run 生效),返回最新 {names, active}
    ipcMain.handle('set-active-replay-profile', (_e, name: string): { names: string[]; active: string } => {
        const ok = setActiveProfile(replayProfilePath, name);
        if (ok) {
            logInfo(`回放行为档已切换为:${name}(下次回放生效)。`);
        }
        const cfg = loadReplayProfile(replayProfilePath);
        return { names: Object.keys(cfg.profiles), active: cfg.activeProfile };
    });

    // 事件钩子:读取配置(供 UI 显示开关与各事件动作数)
    ipcMain.handle('get-hooks-config', (): HooksConfig => {
        return loadHooksConfig(hooksPath);
    });

    // 事件钩子:切换总开关(next-run 生效),返回最新配置
    ipcMain.handle('set-hooks-enabled', (_e, enabled: boolean): HooksConfig => {
        const cfg = setHooksEnabled(hooksPath, enabled === true);
        logInfo(`事件钩子已${cfg.enabled ? '启用' : '禁用'}(下次回放生效)。`);
        return cfg;
    });

    // 事件钩子:导入 hooks.json 文件(校验合法后覆盖生效,复杂 + 涉安全故用导入文件模型)
    ipcMain.handle('import-hooks-config', async (): Promise<{ ok: boolean; error?: string; canceled?: boolean; enabled?: boolean }> => {
        const picked = await dialog.showOpenDialog(mainWindow!, {
            title: '选择 hooks.json 文件',
            defaultPath: hooksPath,
            properties: ['openFile'],
            filters: [{ name: 'JSON 配置文件', extensions: ['json'] }],
        });
        if (picked.canceled || picked.filePaths.length === 0) {
            return { ok: false, canceled: true };
        }
        try {
            const raw = fs.readFileSync(picked.filePaths[0], 'utf-8');
            JSON.parse(raw); // 先验证是合法 JSON
            fs.writeFileSync(hooksPath, raw, 'utf-8'); // 覆盖到 dataRoot;下次加载经 normalize 归一
            const cfg = loadHooksConfig(hooksPath);
            logInfo(`hooks.json 已导入:${picked.filePaths[0]}(启用=${cfg.enabled ? '开' : '关'})`);
            return { ok: true, enabled: cfg.enabled };
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            logError(`导入 hooks.json 失败:${msg}`);
            return { ok: false, error: msg };
        }
    });

    // 列出已注册的外部浏览器接入方式(渲染层据此渲染来源下拉;新增一家浏览器前端零改动)
    ipcMain.handle('list-browser-providers', (): Array<{ name: string; label: string }> => {
        return listBrowserProviders();
    });

    // 按当前配置试连一次外部浏览器:连上立刻断开,不跑宏。
    // 价值在于「配错了当场知道」——否则用户要等一次回放失败才发现端口/环境编号不对。
    ipcMain.handle(
        'test-external-browser',
        async (): Promise<{ ok: boolean; detail?: string; error?: string }> => {
            const cfg = loadBrowserConfig(browserConfigPath, defaultProfileDir);
            let launched: Awaited<ReturnType<typeof startExternalBrowser>> | null = null;
            try {
                launched = await startExternalBrowser(cfg.external);
                const browser = await chromium.connectOverCDP(launched.wsEndpoint);
                const pages = browser.contexts()[0]?.pages() ?? [];
                const detail = `${cfg.external.provider},现有页面 ${pages.length} 个`;
                await browser.close().catch(() => undefined);
                logInfo(`外部浏览器试连成功:${detail}`);
                return { ok: true, detail };
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                logError(`外部浏览器试连失败:${msg}`);
                return { ok: false, error: msg };
            } finally {
                // 试连也要归还环境:否则 AdsPower 侧会一直认为该环境在运行,下次启动直接失败
                if (launched) {
                    await launched.stop().catch(() => undefined);
                }
            }
        }
    );

    // 选择 profile 目录(目录对话框),返回所选路径或 null(取消)
    ipcMain.handle('choose-user-data-dir', async (): Promise<string | null> => {
        const result = await dialog.showOpenDialog(mainWindow!, {
            title: '选择浏览器 profile 目录',
            defaultPath: loadBrowserConfig(browserConfigPath, defaultProfileDir).userDataDir,
            properties: ['openDirectory', 'createDirectory'],
        });
        if (result.canceled || result.filePaths.length === 0) {
            return null;
        }
        return result.filePaths[0];
    });
}

/** 依据 browser-config.json 组装回放会话选项(外部浏览器 / 持久化目录 + 录制 cookie 注入) */
async function buildSessionOptions(): Promise<SessionOptions> {
    const cfg = loadBrowserConfig(browserConfigPath, defaultProfileDir);
    const options: SessionOptions = {};
    // 接管外部浏览器:整套「自启」专属选项一律不组装(拦截规则 / 回放行为档不在此列,它们对两种来源都生效)。
    // 逐条说明为什么不是「顺带也带上」——① 内核回退链无意义(浏览器不是我们启的);② 持久化目录会被忽略;
    // ③ cookie/localStorage 注入**有害**:外部环境自带维护好的登录态,再灌一份录制期的旧 cookie
    // 只会污染它、甚至把已登录的账号顶掉。
    if (cfg.launchMode === 'external') {
        options.externalBrowser = cfg.external;
        const target =
            cfg.external.provider === 'adspower'
                ? `环境 ${cfg.external.profileId || '(未填)'} @ ${cfg.external.apiBase}`
                : cfg.external.endpoint || '(未填端点)';
        logInfo(`回放将接管外部浏览器:${cfg.external.provider} → ${target}`);
        if (cfg.persistProfile || cfg.injectRecordingSession || cfg.injectRecordingLocalStorage) {
            logInfo(
                '注意:接管外部浏览器时,持久化目录 / 录制 cookie / 录制 localStorage 三项注入一律跳过' +
                    '(外部环境自带登录态,注入反而会污染它)。'
            );
        }
    } else {
        // 优先用本机真 Chrome/Edge 内核回放(反检测);core 层据此走内核回退链
        options.preferSystemChrome = cfg.useSystemChrome;
        if (cfg.useSystemChrome) {
            logInfo('回放将优先尝试本机 Chrome/Edge 内核(反检测),失败回退捆绑 Chromium。');
        }
        if (cfg.persistProfile) {
            // 兜底建目录,避免 launchPersistentContext 因目录不存在报错
            if (!fs.existsSync(cfg.userDataDir)) {
                fs.mkdirSync(cfg.userDataDir, { recursive: true });
            }
            options.userDataDir = cfg.userDataDir;
            logInfo(`回放将复用持久化浏览器目录:${cfg.userDataDir}`);
        }
        if (cfg.injectRecordingSession) {
            // webview 用默认 session,这里导出其全部 cookies 注入回放
            const electronCookies = await session.defaultSession.cookies.get({});
            const cookies = toPlaywrightCookies(electronCookies);
            if (cookies.length > 0) {
                options.cookies = cookies;
                logInfo(`将注入录制会话 cookies:${cookies.length} 条`);
            } else {
                logInfo('录制会话无可注入的 cookies(默认 session 为空)。');
            }
        }
        if (cfg.injectRecordingLocalStorage) {
            // localStorage 无 session 级 API,只能在录制 webview 页面上下文里读;且按 origin 隔离,
            // 实时 webview 只能拿到「当前页面所在 origin」的 localStorage(已在文档注明此限制)。
            const ls = await captureRecordingLocalStorage();
            if (ls) {
                options.localStorage = { [ls.origin]: ls.items };
                logInfo(`将注入录制 localStorage:origin ${ls.origin},共 ${Object.keys(ls.items).length} 条`);
            } else {
                logInfo('录制会话无可注入的 localStorage(当前页非 http(s) 或为空)。');
            }
        }
    }
    // 回放端请求改写 + 只记录不修改支路:复用录制端同一份 request-rules.json(与录制端共用),
    // 每次回放开始都重新读取,天然取到最新规则(无需运行中热更新)。
    // 门槛放宽:改写(enabled+规则)或记录(record.enabled)任一开启,都把 config 带给 runner——
    // record-only(改写 enabled:false)也要能记录。两支路在 runner 内各自独立判断,互不启停。
    const requestRules = loadRequestRules(requestRulesPath);
    // 各支路 active = 总闸 enabled 且 支路分闸 sections[支路] 未显式关 且 该支路有规则。
    // record 独立(不看 enabled、也不看 sections,用它自己的 record.enabled)。
    const rewriteActive =
        requestRules.enabled && sectionEnabled(requestRules, 'rules') && requestRules.rules.length > 0;
    const recordActive = requestRules.record?.enabled === true;
    const resendActive =
        requestRules.enabled &&
        sectionEnabled(requestRules, 'resends') &&
        (requestRules.resends?.length ?? 0) > 0;
    const responseRuleActive =
        requestRules.enabled &&
        sectionEnabled(requestRules, 'responseRules') &&
        (requestRules.responseRules?.length ?? 0) > 0;
    const requestHeaderActive =
        requestRules.enabled &&
        sectionEnabled(requestRules, 'requestHeaderRules') &&
        (requestRules.requestHeaderRules?.length ?? 0) > 0;
    const blockActive =
        requestRules.enabled &&
        sectionEnabled(requestRules, 'blocks') &&
        (requestRules.blocks?.length ?? 0) > 0;
    const dumpActive =
        requestRules.enabled &&
        sectionEnabled(requestRules, 'dumps') &&
        (requestRules.dumps?.length ?? 0) > 0;
    const replaceActive =
        requestRules.enabled &&
        sectionEnabled(requestRules, 'bodyReplaces') &&
        (requestRules.bodyReplaces?.length ?? 0) > 0;
    if (
        rewriteActive ||
        recordActive ||
        resendActive ||
        responseRuleActive ||
        requestHeaderActive ||
        blockActive ||
        dumpActive ||
        replaceActive
    ) {
        options.requestRules = requestRules;
        if (rewriteActive) {
            logInfo(`回放将按 ${requestRules.rules.length} 条规则改写命中的 POST 请求体。`);
        }
        if (resendActive) {
            logInfo(`回放将按 ${requestRules.resends!.length} 条重发规则在命中后延时重发请求。`);
        }
        if (responseRuleActive) {
            logInfo(
                `回放将按 ${requestRules.responseRules!.length} 条响应头规则在满足条件时改写响应头。`
            );
        }
        if (requestHeaderActive) {
            logInfo(
                `回放将按 ${requestRules.requestHeaderRules!.length} 条请求头规则在满足条件时改写请求头。`
            );
        }
        if (blockActive) {
            logInfo(`回放将按 ${requestRules.blocks!.length} 条真拦截规则硬阻断命中的请求。`);
        }
        if (dumpActive) {
            logInfo(
                `回放将按 ${requestRules.dumps!.length} 条落盘规则把命中请求的完整二进制请求体写成文件(dumps/)。`
            );
        }
        if (replaceActive) {
            logInfo(
                `回放将按 ${requestRules.bodyReplaces!.length} 条替换规则用本地文件整体替换命中请求的请求体。`
            );
        }
        if (recordActive) {
            logInfo(
                `回放将记录请求时间线(只记录不修改),匹配 URL:${requestRules.record?.urlPattern || '全部'}。`
            );
            if (requestRules.record?.saveBodies?.length) {
                logInfo(
                    `回放将按 ${requestRules.record.saveBodies.length} 条 saveBodies 规则把命中请求的请求/响应体各落盘成独立文件(dumps/)。`
                );
            }
        }
    }
    // 回放行为档:每次回放开始读一次(next-run 生效,与 browser-config 同类),取当前档带给 runner。
    const replayCfg = loadReplayProfile(replayProfilePath);
    options.replayProfile = resolveActiveProfile(replayCfg);
    if (replayCfg.activeProfile !== 'default') {
        logInfo(`回放行为档:${replayCfg.activeProfile}(自定义超时/重试/延时/翻页节奏生效)。`);
    }
    return options;
}

/**
 * 读取录制 webview 当前页面 origin 的 localStorage。
 * 仅当存在 guest webContents、其未销毁、且当前页 origin 为 http(s) 且 localStorage 非空时返回数据,
 * 否则返回 null(异常一律吞掉,不阻断回放)。
 */
async function captureRecordingLocalStorage(): Promise<{ origin: string; items: Record<string, string> } | null> {
    const wc = recordingWebContents;
    if (!wc || wc.isDestroyed()) {
        return null;
    }
    try {
        const result = (await wc.executeJavaScript(
            `(() => {
                try {
                    const origin = location.origin;
                    if (!origin || !/^https?:/.test(origin)) return null;
                    const items = {};
                    for (let i = 0; i < localStorage.length; i++) {
                        const k = localStorage.key(i);
                        if (k !== null) items[k] = localStorage.getItem(k);
                    }
                    return Object.keys(items).length > 0 ? { origin, items } : null;
                } catch (e) { return null; }
            })()`
        )) as { origin: string; items: Record<string, string> } | null;
        return result;
    } catch (err) {
        logError(`读取录制 localStorage 失败:${(err as Error).message}`);
        return null;
    }
}

/** 把 Electron cookie 转成 Playwright addCookies 形状;无 domain 或转换失败的单条跳过 */
function toPlaywrightCookies(electronCookies: Cookie[]): BrowserCookie[] {
    const out: BrowserCookie[] = [];
    for (const c of electronCookies) {
        try {
            if (!c.domain) {
                continue; // Playwright 要求 domain+path(或 url),无 domain 无法定位
            }
            const cookie: BrowserCookie = {
                name: c.name,
                value: c.value,
                domain: c.domain, // 允许前导「.」(通配子域),Playwright 接受
                path: c.path || '/',
                expires: c.expirationDate ?? -1, // 无过期则按会话 cookie
                httpOnly: c.httpOnly,
                secure: c.secure,
            };
            // sameSite 映射:unspecified 省略;None 但非 secure 时也省略(避免 addCookies 校验报错)
            if (c.sameSite === 'strict') {
                cookie.sameSite = 'Strict';
            } else if (c.sameSite === 'lax') {
                cookie.sameSite = 'Lax';
            } else if (c.sameSite === 'no_restriction' && c.secure) {
                cookie.sameSite = 'None';
            }
            out.push(cookie);
        } catch {
            // 单条转换异常跳过,不影响其余 cookies
        }
    }
    return out;
}

/** 生成形如 20260622-153012 的时间戳 */
function timestamp(): string {
    const d = new Date();
    const pad = (n: number): string => String(n).padStart(2, '0');
    return (
        `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
        `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    );
}

app.whenReady().then(() => {
    ensureDirs();
    // 启动即确保 ai-config.json 存在(不存在则写默认配置),并打出绝对路径便于定位
    try {
        loadAiConfig();
        logInfo(`AI 配置文件路径:${getConfigPath()}`);
    } catch (err) {
        logError(`初始化 AI 配置文件失败:${(err as Error).message}`);
    }
    registerIpc();
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
