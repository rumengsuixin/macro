// 主窗口 preload:通过 contextBridge 向渲染进程安全地暴露 electronAPI。
// 渲染进程只能通过这些方法与主进程通信,Playwright 等对象不会暴露给渲染进程。
import { contextBridge, ipcRenderer } from 'electron';
import type { Macro, MacroCaptures, MacroSummary, ExtractRow, ExtractField, RunResult, RunMacroOptions, BrowserConfig, PostProcessorManifest, PostProcessResult } from '../core/macro-types';
import type { LogMessage } from '../core/logger';
import type { GenerateInput, GenerateResult, ProfileSummary, FixSelectorInput, FixSelectorResult } from '../core/ai-extract';
import type { BankIntegrateConfig } from '../core/post-processors/bank-integrate-config';
import type { WatchOptions, WatchStatus } from '../core/passive-watcher';
import type { WatchTaskConfig } from '../storage/watch-task-store';

/** AI 配置档列表返回结构 */
export interface AiProfilesInfo {
    profiles: ProfileSummary[];
    defaultProfile: string;
}

/** 配置中心:单个可编辑配置的元信息(list-config-files 返回项) */
export interface ConfigFileInfo {
    name: string;
    label: string;
    description: string;
    editor: 'bank-form' | 'open-only';
    exists: boolean;
}
type AiGenerateInput = GenerateInput;
type AiGenerateResult = GenerateResult;

/** 旁路监听的推送事件:每轮采集完/变化/出错都推一条,UI 据此显示「还活着」而不只是「变了才有反应」 */
export interface WatchUpdateEvent {
    kind: 'tick' | 'change' | 'error' | 'download';
    /** 这条事件属于哪个监听任务(多任务下 UI 靠它归位;老的单任务恒为 'default') */
    taskId?: string;
    at: string;
    rows?: ExtractRow[];
    message?: string;
    status: WatchStatus;
}

/** 启动监听的入参(external 决定接管哪个浏览器) */
export interface WatchStartInput {
    url: string;
    extract: WatchOptions['extract'];
    intervalMs: number;
    refresh?: WatchOptions['refresh'];
    /** 两轮之间允不允许把监听窗口收走(降空白页甚至关掉,到点重建) */
    allowRecycle?: boolean;
    external: WatchOptions['external'];
    downloadPattern?: string;
    /** 行键字段名:用哪个字段认「同一行」,从而识别出改值;留空只认得出增删 */
    rowKey?: string;
}

/** 回放暂停事件:主进程在执行到 pause 步骤时推送 */
export interface PauseEvent {
    runId: number;
    stepIndex: number;
    reason?: string;
    timeout?: number;
}

/** 被拦截(挂起)请求事件:命中 blocks 中 mode:'hold' 规则时主进程推送,等人工放行/阻断 */
export interface HeldRequestEvent {
    runId: number;
    holdId: number;
    url: string;
    method: string;
    resourceType?: string;
    /** 是否为工具重发请求(带 x-macro-resend);true=重发、false/缺省=真实请求。供 UI 区分展示 */
    isResend?: boolean;
}

const api = {
    /** 获取 webview 录制 preload 的绝对路径 */
    getWebviewPreloadPath: (): Promise<string> => ipcRenderer.invoke('get-webview-preload-path'),

    /** 保存宏(弹出保存对话框),返回写入路径或 null(取消);captures 为离线校正用的选择器上下文旁车 */
    saveMacro: (macro: Macro, captures?: MacroCaptures | null): Promise<string | null> =>
        ipcRenderer.invoke('save-macro', macro, captures),

    /** 加载宏(弹出打开对话框),返回 {macro, captures, filePath} 或 null(取消) */
    loadMacro: (): Promise<{ macro: Macro; captures: MacroCaptures | null; filePath: string } | null> =>
        ipcRenderer.invoke('load-macro'),

    /** 静默持久化宏 + 旁车到指定路径(不弹对话框),供实时自动保存;返回写入路径或 null */
    persistMacro: (macro: Macro, captures: MacroCaptures | null, filePath: string): Promise<string | null> =>
        ipcRenderer.invoke('persist-macro', macro, captures, filePath),

    /** 列出 macros/ 目录下所有宏摘要(驱动宏库面板) */
    listMacros: (): Promise<MacroSummary[]> => ipcRenderer.invoke('list-macros'),

    /** 按路径读取宏(不弹对话框),返回 {macro, captures, filePath} 或 null;供宏库面板「打开」/「后台运行」 */
    readMacro: (filePath: string): Promise<{ macro: Macro; captures: MacroCaptures | null; filePath: string } | null> =>
        ipcRenderer.invoke('read-macro', filePath),

    /** 用系统文件管理器打开默认加载宏的目录(宏库面板「打开文件夹」) */
    openMacrosDir: (): Promise<string> => ipcRenderer.invoke('open-macros-dir'),

    /**
     * 运行宏,返回结构化结果。
     * options 为**本次运行的意图**(不随宏文件走):补抓开关 + 宏文件路径(给补抓快照定唯一键);
     * 缺省 = 现状行为(全量抓取)。
     */
    runMacro: (macro: Macro, options?: RunMacroOptions): Promise<RunResult> =>
        ipcRenderer.invoke('run-macro', macro, options),

    /** 导出 Excel(弹出保存对话框);fields=当前宏字段定义,用于按 label/order/hidden/格式 出表 */
    exportExcel: (rows: ExtractRow[], fields?: ExtractField[]): Promise<string | null> =>
        ipcRenderer.invoke('export-excel', rows, fields),

    /** 列出回放行为档(下拉数据源):{names, active} */
    getReplayProfiles: (): Promise<{ names: string[]; active: string }> =>
        ipcRenderer.invoke('get-replay-profiles'),

    /** 切换当前生效回放行为档(下次回放生效),返回最新 {names, active} */
    setActiveReplayProfile: (name: string): Promise<{ names: string[]; active: string }> =>
        ipcRenderer.invoke('set-active-replay-profile', name),

    /** 读取事件钩子配置(供 UI 显示开关) */
    getHooksConfig: (): Promise<{ enabled: boolean; events: Record<string, unknown[]> }> =>
        ipcRenderer.invoke('get-hooks-config'),

    /** 切换事件钩子总开关(下次回放生效),返回最新配置 */
    setHooksEnabled: (enabled: boolean): Promise<{ enabled: boolean; events: Record<string, unknown[]> }> =>
        ipcRenderer.invoke('set-hooks-enabled', enabled),

    /** 导入 hooks.json 文件(覆盖生效) */
    importHooksConfig: (): Promise<{ ok: boolean; error?: string; canceled?: boolean; enabled?: boolean }> =>
        ipcRenderer.invoke('import-hooks-config'),

    /** 列出可用后处理器插件(驱动可选插件列表) */
    listPlugins: (): Promise<PostProcessorManifest[]> => ipcRenderer.invoke('list-plugins'),

    /** 直接运行某插件(弹文件选择,对所选文件直接处理,不跑宏);outputDir=独立工具指定的输出目录(可选) */
    runPlugin: (type: string, outputDir?: string): Promise<{ canceled?: boolean; results?: PostProcessResult[] }> =>
        ipcRenderer.invoke('run-plugin', type, outputDir),

    /** 弹目录框选择独立工具输出目录,返回路径或 null(取消) */
    chooseOutputDir: (): Promise<string | null> => ipcRenderer.invoke('choose-output-dir'),

    /** 用系统文件管理器打开独立工具输出目录(空/失效则打开默认 exports) */
    openOutputDir: (dir: string): Promise<string> => ipcRenderer.invoke('open-output-dir', dir),

    /** 只读取默认导出目录绝对路径(未设自定义目录时显示用) */
    getExportsDir: (): Promise<string> => ipcRenderer.invoke('get-exports-dir'),

    /** 列出 AI 配置档 */
    aiListProfiles: (): Promise<AiProfilesInfo> => ipcRenderer.invoke('ai-list-profiles'),

    /** 调用 AI 生成提取规则 */
    aiGenerateExtract: (input: AiGenerateInput): Promise<AiGenerateResult> =>
        ipcRenderer.invoke('ai-generate-extract', input),

    /** 调用 AI 校正单个步骤的脆弱选择器 */
    aiFixSelector: (input: FixSelectorInput): Promise<FixSelectorResult> =>
        ipcRenderer.invoke('ai-fix-selector', input),

    /** 上传并校验 ai-config.json,通过则覆盖生效 */
    importAiConfig: (): Promise<{ ok: boolean; error?: string; canceled?: boolean; profileCount?: number }> =>
        ipcRenderer.invoke('import-ai-config'),

    /** 读取浏览器登录态复用配置 */
    getBrowserConfig: (): Promise<BrowserConfig> => ipcRenderer.invoke('get-browser-config'),

    /** 更新浏览器登录态复用配置(传 patch),返回最新配置 */
    setBrowserConfig: (patch: Partial<BrowserConfig>): Promise<BrowserConfig> =>
        ipcRenderer.invoke('set-browser-config', patch),

    /** 弹目录对话框选择 profile 目录,返回路径或 null(取消) */
    chooseUserDataDir: (): Promise<string | null> => ipcRenderer.invoke('choose-user-data-dir'),

    /** 列出已注册的外部浏览器接入方式(驱动来源下拉) */
    listBrowserProviders: (): Promise<Array<{ name: string; label: string }>> =>
        ipcRenderer.invoke('list-browser-providers'),

    /** 按当前配置试连一次外部浏览器(连上即断开,不跑宏) */
    testExternalBrowser: (): Promise<{ ok: boolean; detail?: string; error?: string }> =>
        ipcRenderer.invoke('test-external-browser'),

    // ===== 配置中心(可视化编辑运行时配置)=====
    /** 列出可编辑配置 + 各自是否已生成(驱动配置中心列表) */
    listConfigFiles: (): Promise<ConfigFileInfo[]> => ipcRenderer.invoke('list-config-files'),

    /** 读取 bank-integrate 配置(首次自动生成 + 归一),供表单预填 */
    readBankIntegrateConfig: (): Promise<BankIntegrateConfig> =>
        ipcRenderer.invoke('read-bank-integrate-config'),

    /** 保存 bank-integrate 配置(表单 → JSON),返回 {ok, error?} */
    saveBankIntegrateConfig: (cfg: BankIntegrateConfig): Promise<{ ok: boolean; error?: string }> =>
        ipcRenderer.invoke('save-bank-integrate-config', cfg),

    /** 在系统文件管理器中定位某配置文件(未生成则打开 config 目录);name 走白名单 */
    revealConfigFile: (name: string): Promise<void> => ipcRenderer.invoke('reveal-config-file', name),

    /** 用系统文件管理器打开 config 配置目录 */
    openConfigDir: (): Promise<string> => ipcRenderer.invoke('open-config-dir'),

    /** 弹文件对话框选可执行文件(win 过滤 .exe),返回路径或 null(取消) */
    chooseExecutableFile: (): Promise<string | null> => ipcRenderer.invoke('choose-executable-file'),

    /** 订阅主进程日志推送 */
    onLog: (callback: (msg: LogMessage) => void): void => {
        ipcRenderer.on('log', (_event, msg: LogMessage) => callback(msg));
    },

    /** 订阅回放暂停事件(执行到 pause 步骤时触发) */
    onMacroPaused: (callback: (info: PauseEvent) => void): void => {
        ipcRenderer.on('macro-paused', (_event, info: PauseEvent) => callback(info));
    },

    /** 通知主进程「继续」回放(需带回对应的 runId) */
    resumeMacro: (runId: number): void => {
        ipcRenderer.send('resume-macro', runId);
    },

    /** 订阅「本次运行已开始」事件(带 runId,供停止按钮回传) */
    onMacroRunStarted: (callback: (info: { runId: number }) => void): void => {
        ipcRenderer.on('macro-run-started', (_event, info: { runId: number }) => callback(info));
    },

    /** 通知主进程「停止」回放(需带回对应的 runId) */
    stopMacro: (runId: number): void => {
        ipcRenderer.send('stop-macro', runId);
    },

    /** 订阅「请求被挂起」推送(blocks mode:'hold' 命中):回调收到待放行的请求信息 */
    onRequestHeld: (callback: (info: HeldRequestEvent) => void): void => {
        ipcRenderer.on('request-held', (_event, info: HeldRequestEvent) => callback(info));
    },

    /** 订阅「挂起请求全部清空」推送(回放结束/停止时):回调清空 UI 列表 */
    onRequestHoldsCleared: (callback: (info: { runId: number }) => void): void => {
        ipcRenderer.on('request-holds-cleared', (_event, info: { runId: number }) => callback(info));
    },

    /** 放行某条被挂起的请求(route.continue) */
    continueRequest: (runId: number, holdId: number): void => {
        ipcRenderer.send('continue-request', { runId, holdId });
    },

    /** 阻断某条被挂起的请求(route.abort) */
    abortRequest: (runId: number, holdId: number): void => {
        ipcRenderer.send('abort-request', { runId, holdId });
    },

    /** 启动旁路监听(同一时刻只允许一个);失败返回中文原因,不抛异常 */
    startWatch: (input: WatchStartInput): Promise<{ ok: boolean; error?: string }> =>
        ipcRenderer.invoke('watch-start', input),

    /** 停止旁路监听。幂等:没在跑也返回 ok */
    stopWatch: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('watch-stop'),

    /** 查询监听状态;没有在跑返回 null(含「用户手动关了监听窗口」导致的自行停止) */
    watchStatus: (): Promise<WatchStatus | null> => ipcRenderer.invoke('watch-status'),

    /** 用系统文件管理器打开监听记录目录 */
    openWatchDir: (): Promise<string> => ipcRenderer.invoke('open-watch-dir'),

    /** 读任务表(含每个任务当前/最后一次的状态) */
    listWatchTasks: (): Promise<{
        tasks: WatchTaskConfig[];
        statuses: Array<{ id: string; status: WatchStatus }>;
    }> => ipcRenderer.invoke('watch-tasks-list'),

    /** 新增或覆盖一条任务(按 id),返回写回后的整表 */
    saveWatchTask: (task: WatchTaskConfig): Promise<{ tasks: WatchTaskConfig[] }> =>
        ipcRenderer.invoke('watch-task-save', task),

    /** 删一条任务(在跑的会先停掉) */
    deleteWatchTask: (id: string): Promise<{ tasks: WatchTaskConfig[] }> =>
        ipcRenderer.invoke('watch-task-delete', id),

    /** 起任务表里的某条;失败返回中文原因 */
    startWatchTask: (id: string): Promise<{ ok: boolean; error?: string }> =>
        ipcRenderer.invoke('watch-task-start', id),

    /** 停任务表里的某条。幂等 */
    stopWatchTask: (id: string): Promise<{ ok: boolean }> =>
        ipcRenderer.invoke('watch-task-stop', id),

    /** 一键起所有勾了「随全部启动」的任务;逐条报结果,一条失败不影响其余 */
    startAllWatchTasks: (): Promise<Array<{ id: string; ok: boolean; error?: string }>> =>
        ipcRenderer.invoke('watch-tasks-start-all'),

    /** 全停 */
    stopAllWatch: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('watch-stop-all'),

    /** 订阅监听推送(每轮一条) */
    onWatchUpdate: (callback: (info: WatchUpdateEvent) => void): void => {
        ipcRenderer.on('watch-update', (_event, info: WatchUpdateEvent) => callback(info));
    },
};

contextBridge.exposeInMainWorld('electronAPI', api);

export type ElectronAPI = typeof api;
