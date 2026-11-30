// 渲染进程逻辑:UI 交互、收集录制步骤、调用 electronAPI。
// 本文件自包含:仅依赖 DOM 与 window.electronAPI,不导入任何 Node / core 模块,
// 因此 Playwright 等对象不会进入渲染进程。

// ===== 本地类型声明(与主进程 DSL 结构对应,但保持解耦) =====
interface Step {
    type: string;
    [key: string]: unknown;
}

interface Macro {
    name: string;
    version: number;
    steps: Step[];
    extract?: unknown;
    postProcess?: Array<{ type: string; options?: Record<string, unknown> }>;
    /** 检查失败的默认处置:stop(缺省)/ continue(记录失败继续跑) */
    assertOnFail?: 'stop' | 'continue';
    /** 上传步骤相对路径的基准目录 */
    baseDir?: string;
}

interface LogMessage {
    level: 'info' | 'error';
    message: string;
    time: string;
}

interface RunError {
    stepIndex: number;
    stepType: string;
    selector?: string;
    url?: string;
    message: string;
    screenshot?: string;
}

interface PostProcessResult {
    type: string;
    output?: string;
    message: string;
}

interface PostProcessorManifest {
    type: string;
    label: string;
    description: string;
    /** true=独立工具(渲染到独立工具板块、无复选框);缺省=随宏勾选的后处理器 */
    standalone?: boolean;
    /** 示例文件名列表(渲染成可点复制的示例 chip);缺省则不展示 */
    examples?: string[];
    /** false=不渲染「直接运行」按钮(输入来自回放本身、非人工选文件);缺省 true */
    directRun?: boolean;
    /** 该插件可配的选项字段(渲染成文本输入,值随宏存进 postProcess[].options);缺省则无可配项 */
    optionFields?: Array<{ key: string; label: string; placeholder?: string; hint?: string }>;
}

/** 单条检查的结果(与主进程 AssertResult 对应) */
interface AssertResult {
    stepIndex: number;
    name?: string;
    check: string;
    selector?: string;
    session: string;
    passed: boolean;
    expected: string;
    actual: string;
    message: string;
    url?: string;
    screenshot?: string;
    elapsedMs: number;
}

interface RunResult {
    ok: boolean;
    /** 总结果:pass=跑完且检查全过;fail=出错或有检查没过 */
    verdict?: 'pass' | 'fail';
    /** 每条检查的结果 */
    assertions?: AssertResult[];
    rows?: Record<string, string>[];
    downloads?: string[];
    postProcessed?: PostProcessResult[];
    /** 用户中途点「停止回放」主动中止(非失败) */
    cancelled?: boolean;
    error?: RunError;
    /** 回放记录的每步真实页面 URL(与 steps 同序,取不到为 null);供旧宏回填 recordedUrl */
    stepUrls?: (string | null)[];
}

/** 单次运行的选项(每次运行的意图,不随宏文件走;与主进程 RunMacroOptions 对应) */
interface RunMacroOptions {
    /** 宏文件绝对路径:给补抓快照定唯一键(宏名会重复);未保存过的宏为空 */
    macroPath?: string;
    /** 本次是否复用补抓快照跳过已抓成功的详情项;缺省 false = 全量抓 */
    resume?: boolean;
}

/** 宏库列表项摘要(与主进程 MacroSummary 对应) */
interface MacroSummary {
    filePath: string;
    name: string;
    stepCount: number;
    modifiedMs: number;
}

interface AiProfileSummary {
    id: string;
    label: string;
    type: string;
    model?: string;
}

interface AiProfilesInfo {
    profiles: AiProfileSummary[];
    defaultProfile: string;
}

interface AiGenerateResult {
    ok: boolean;
    profileId: string;
    profileLabel: string;
    rules?: unknown;
    raw?: string;
    error?: string;
    /** 本次实际使用的会话 key(自检回路重生成时回传以复用同一 agent 会话) */
    sessionKey?: string;
    elapsedMs: number;
}

interface PauseEvent {
    runId: number;
    stepIndex: number;
    reason?: string;
    timeout?: number;
}

/** 被拦截(挂起)请求事件:命中 blocks 中 mode:'hold' 规则时主进程推送(与 preload HeldRequestEvent 同构) */
interface HeldRequestEvent {
    runId: number;
    holdId: number;
    url: string;
    method: string;
    resourceType?: string;
    /** 是否为工具重发请求(带 x-macro-resend);true=重发、false/缺省=真实请求 */
    isResend?: boolean;
}

/** 外部浏览器接入配置(与主进程 ExternalBrowserConfig 同构) */
interface ExternalBrowserConfig {
    provider: string;
    endpoint: string;
    apiBase: string;
    profileId: string;
    apiKey: string;
    closeOnFinish: boolean;
}

/** 浏览器登录态复用配置(与主进程 BrowserConfig 同构) */
interface BrowserConfig {
    launchMode: 'builtin' | 'external';
    external: ExternalBrowserConfig;
    persistProfile: boolean;
    userDataDir: string;
    injectRecordingSession: boolean;
    injectRecordingLocalStorage: boolean;
    useSystemChrome: boolean;
}

/** 元素录制时的 DOM 上下文(离线 AI 校正用),与 core 的 StepCapture 对应 */
interface StepCapture {
    outerHTML: string;
    ancestors: string;
    contextHtml: string;
}
/** 宏旁车结构(与宏 steps 同序对齐) */
interface MacroCaptures {
    version: number;
    steps: ({ type: string; selector: string; capture: StepCapture } | null)[];
}

/** 银行整合单个业务线配置(与 core BankIntegrateMode 同构) */
interface BankIntegrateMode {
    executable: string;
    description?: string;
    examples?: string[];
}

/** 银行整合配置(与 core BankIntegrateConfig 同构) */
interface BankIntegrateConfig {
    timeoutMs?: number;
    modes: Record<string, BankIntegrateMode>;
}

/** 配置中心:单个可编辑配置的元信息(与 preload ConfigFileInfo 同构) */
interface ConfigFileInfo {
    name: string;
    label: string;
    description: string;
    editor: 'bank-form' | 'open-only';
    exists: boolean;
}

interface ElectronAPI {
    saveMacro(macro: Macro, captures?: MacroCaptures | null): Promise<string | null>;
    loadMacro(): Promise<{ macro: Macro; captures: MacroCaptures | null; filePath: string } | null>;
    persistMacro(macro: Macro, captures: MacroCaptures | null, filePath: string): Promise<string | null>;
    listMacros(): Promise<MacroSummary[]>;
    readMacro(filePath: string): Promise<{ macro: Macro; captures: MacroCaptures | null; filePath: string } | null>;
    openMacrosDir(): Promise<string>;
    runMacro(macro: Macro, options?: RunMacroOptions): Promise<RunResult>;
    exportExcel(rows: Record<string, string>[], fields?: Array<Record<string, unknown>>): Promise<string>;
    getReplayProfiles(): Promise<{ names: string[]; active: string }>;
    setActiveReplayProfile(name: string): Promise<{ names: string[]; active: string }>;
    getHooksConfig(): Promise<{ enabled: boolean; events: Record<string, unknown[]> }>;
    setHooksEnabled(enabled: boolean): Promise<{ enabled: boolean; events: Record<string, unknown[]> }>;
    importHooksConfig(): Promise<{ ok: boolean; error?: string; canceled?: boolean; enabled?: boolean }>;
    listPlugins(): Promise<PostProcessorManifest[]>;
    runPlugin(type: string, outputDir?: string): Promise<{ canceled?: boolean; results?: PostProcessResult[] }>;
    chooseOutputDir(): Promise<string | null>;
    pickUploadFiles(): Promise<string[]>;
    openOutputDir(dir: string): Promise<string>;
    getExportsDir(): Promise<string>;
    onLog(cb: (msg: LogMessage) => void): void;
    onMacroPaused(cb: (info: PauseEvent) => void): void;
    resumeMacro(runId: number): void;
    onMacroRunStarted(cb: (info: { runId: number }) => void): void;
    stopMacro(runId: number): void;
    onRequestHeld(cb: (info: HeldRequestEvent) => void): void;
    onRequestHoldsCleared(cb: (info: { runId: number }) => void): void;
    continueRequest(runId: number, holdId: number): void;
    abortRequest(runId: number, holdId: number): void;
    aiListProfiles(): Promise<AiProfilesInfo>;
    aiGenerateExtract(input: {
        requirement: string;
        html: string;
        profileId?: string;
        mode?: 'single' | 'list' | 'list-detail' | 'list-action';
        baseRules?: unknown;
        /** 上一轮选择器实测反馈(自检回路重生成时附带) */
        feedback?: string;
        /** 复用同一 agent 会话的 key(多轮修复保留上下文) */
        sessionKey?: string;
    }): Promise<AiGenerateResult>;
    aiFixSelector(input: {
        profileId?: string;
        current: string;
        reason?: string;
        elementHtml: string;
        ancestors?: string;
        feedback?: string;
        sessionKey?: string;
    }): Promise<{
        ok: boolean;
        selector?: string;
        error?: string;
        sessionKey?: string;
        profileLabel: string;
        elapsedMs: number;
    }>;
    importAiConfig(): Promise<{ ok: boolean; error?: string; canceled?: boolean; profileCount?: number }>;
    getBrowserConfig(): Promise<BrowserConfig>;
    setBrowserConfig(patch: Partial<BrowserConfig>): Promise<BrowserConfig>;
    chooseUserDataDir(): Promise<string | null>;
    listBrowserProviders(): Promise<Array<{ name: string; label: string }>>;
    testExternalBrowser(): Promise<{ ok: boolean; detail?: string; error?: string }>;
    // ===== 配置中心 =====
    listConfigFiles(): Promise<ConfigFileInfo[]>;
    readBankIntegrateConfig(): Promise<BankIntegrateConfig>;
    saveBankIntegrateConfig(cfg: BankIntegrateConfig): Promise<{ ok: boolean; error?: string }>;
    revealConfigFile(name: string): Promise<void>;
    openConfigDir(): Promise<string>;
    chooseExecutableFile(): Promise<string | null>;
    // ===== 旁路监听 =====
    startWatch(input: {
        url: string;
        extract: unknown;
        intervalMs: number;
        refresh?: 'reload' | 'none';
        allowRecycle?: boolean;
        external: unknown;
        downloadPattern?: string;
        rowKey?: string;
    }): Promise<{ ok: boolean; error?: string }>;
    stopWatch(): Promise<{ ok: boolean }>;
    watchStatus(): Promise<WatchStatusView | null>;
    openWatchDir(): Promise<string>;
    onWatchUpdate(callback: (info: WatchUpdateView) => void): void;
    listWatchTasks(): Promise<{
        tasks: WatchTaskView[];
        statuses: Array<{ id: string; status: WatchStatusView }>;
    }>;
    saveWatchTask(task: WatchTaskView): Promise<{ tasks: WatchTaskView[] }>;
    deleteWatchTask(id: string): Promise<{ tasks: WatchTaskView[] }>;
    startWatchTask(id: string): Promise<{ ok: boolean; error?: string }>;
    stopWatchTask(id: string): Promise<{ ok: boolean }>;
    startAllWatchTasks(): Promise<Array<{ id: string; ok: boolean; error?: string }>>;
    stopAllWatch(): Promise<{ ok: boolean }>;
}

/** 已保存的监听任务(与 storage/watch-task-store 的 WatchTaskConfig 同形) */
interface WatchTaskView {
    id: string;
    name: string;
    url: string;
    intervalSec: number;
    refresh: 'reload' | 'none';
    allowRecycle: boolean;
    rowKey: string;
    downloadPattern: string;
    extract: unknown;
    provider: string;
    profileId: string;
    endpoint: string;
    /** 「全部启动」时带不带它。单独点这条的启动不看这一项 */
    enabled: boolean;
}

/** 主进程推送的监听状态(与 preload 的 WatchStatus 同形;渲染层不引主进程类型) */
interface WatchStatusView {
    running: boolean;
    rounds: number;
    changes: number;
    consecutiveErrors: number;
    lastError: string | null;
    lastRowCount: number;
    /** 连续「什么也没采到」的轮次 */
    consecutiveEmpty: number;
}

/** 监听推送事件:每轮一条,UI 据此显示「还活着」而不只是「变了才有反应」 */
interface WatchUpdateView {
    kind: 'tick' | 'change' | 'error' | 'download';
    /** 这条事件属于哪个任务(多任务下要在事件行里标出来,否则几路混在一起看不出谁是谁) */
    taskId?: string;
    at: string;
    rows?: unknown[];
    /** 这一轮什么也没采到(0 行,或采到行但字段全空) */
    empty?: boolean;
    message?: string;
    status: WatchStatusView;
}

// <webview> 元素需要用到的 Electron 专有方法(DOM lib 未涵盖,这里最小声明)
interface WebviewElement extends HTMLElement {
    src: string;
    getURL(): string;
    send(channel: string, ...args: unknown[]): void;
    executeJavaScript(code: string): Promise<unknown>;
}

interface Window {
    electronAPI: ElectronAPI;
}

// ===== 默认提取规则模板(对应 books.toscrape.com,便于开箱即用) =====
const DEFAULT_EXTRACT = `{
    "mode": "list",
    "listSelector": ".product_pod",
    "fields": [
        { "name": "title", "selector": "h3 a", "type": "attr", "attr": "title" },
        { "name": "price", "selector": ".price_color", "type": "text" },
        { "name": "link", "selector": "h3 a", "type": "attr", "attr": "href" }
    ]
}`;

// ===== DOM 引用 =====
function byId<T extends HTMLElement>(id: string): T {
    return document.getElementById(id) as T;
}

const addressInput = byId<HTMLInputElement>('address');
const nameInput = byId<HTMLInputElement>('macro-name');
const extractInput = byId<HTMLTextAreaElement>('extract');
const stepsEl = byId<HTMLDivElement>('steps');
const stepCountEl = byId<HTMLSpanElement>('step-count');
const logEl = byId<HTMLDivElement>('log');
const recIndicator = byId<HTMLSpanElement>('rec-indicator');
const webview = byId<HTMLElement>('view') as unknown as WebviewElement;

const openBtn = byId<HTMLButtonElement>('open');
const startBtn = byId<HTMLButtonElement>('start');
const stopBtn = byId<HTMLButtonElement>('stop');
const runBtn = byId<HTMLButtonElement>('run');
const stopRunBtn = byId<HTMLButtonElement>('stop-run');
const saveBtn = byId<HTMLButtonElement>('save');
const loadBtn = byId<HTMLButtonElement>('load');
const exportBtn = byId<HTMLButtonElement>('export');
const aiFixAllBtn = byId<HTMLButtonElement>('ai-fix-all');
const autosaveToggle = byId<HTMLInputElement>('autosave-toggle');
const pauseOverlay = byId<HTMLDivElement>('pause-overlay');
const pauseReasonEl = byId<HTMLDivElement>('pause-reason');
const pauseContinueBtn = byId<HTMLButtonElement>('pause-continue');
const pauseStopBtn = byId<HTMLButtonElement>('pause-stop');
const pauseSection = byId<HTMLDivElement>('pause-section');
const holdSection = byId<HTMLDivElement>('hold-section');
const holdListEl = byId<HTMLDivElement>('hold-list');
const holdSelectAll = byId<HTMLInputElement>('hold-select-all');
const holdContinueSelectedBtn = byId<HTMLButtonElement>('hold-continue-selected');
const holdAbortSelectedBtn = byId<HTMLButtonElement>('hold-abort-selected');
const holdSeqIntervalInput = byId<HTMLInputElement>('hold-seq-interval');
const holdContinueSeqBtn = byId<HTMLButtonElement>('hold-continue-sequential');
const holdSeqStopBtn = byId<HTMLButtonElement>('hold-seq-stop');
const confirmOverlay = byId<HTMLDivElement>('confirm-overlay');
const confirmTitleEl = byId<HTMLHeadingElement>('confirm-title');
const confirmMessageEl = byId<HTMLDivElement>('confirm-message');
const confirmOkBtn = byId<HTMLButtonElement>('confirm-ok');
const confirmCancelBtn = byId<HTMLButtonElement>('confirm-cancel');
const aiProfileSel = byId<HTMLSelectElement>('ai-profile');
const aiModeSel = byId<HTMLSelectElement>('ai-mode');
const aiRequirementInput = byId<HTMLTextAreaElement>('ai-requirement');
const aiGenerateBtn = byId<HTMLButtonElement>('ai-generate');
const aiImportBtn = byId<HTMLButtonElement>('ai-import');
const aiStatusEl = byId<HTMLSpanElement>('ai-status');
const aiDetailLinkRow = byId<HTMLDivElement>('ai-detail-link-row');
const aiDetailLinkFieldSel = byId<HTMLSelectElement>('ai-detail-link-field');
// list-action 专属可视化配置区
const aiListActionRow = byId<HTMLDivElement>('ai-list-action-row');
const laListSelectorInput = byId<HTMLInputElement>('la-list-selector');
const laPickListBtn = byId<HTMLButtonElement>('la-pick-list');
const laActionsBox = byId<HTMLDivElement>('la-actions');
const laAddActionBtn = byId<HTMLButtonElement>('la-add-action');
// list-action 行筛选可视化子区
const laFilterMatch = byId<HTMLSelectElement>('la-filter-match');
const laConditionsBox = byId<HTMLDivElement>('la-conditions');
const laVarsBox = byId<HTMLDivElement>('la-vars');
const laAddConditionBtn = byId<HTMLButtonElement>('la-add-condition');
const laAddVarBtn = byId<HTMLButtonElement>('la-add-var');
const appEl = document.querySelector('.app') as HTMLDivElement;
const pickHint = byId<HTMLDivElement>('pick-hint');
const pickCancelBtn = byId<HTMLButtonElement>('pick-cancel');

// ===== 状态 =====
let recording = false;
let steps: Step[] = [];
/** 当前宏的「检查失败默认处置」(宏级 assertOnFail);缺省 = 停下回放 */
let macroAssertOnFail: 'stop' | 'continue' | undefined;
/** 当前宏的上传基准目录(宏级 baseDir);界面不编辑它,只负责原样保留 */
let macroBaseDir: string | undefined;
let lastRows: Record<string, string>[] = [];
// 当前宏文件路径(加载 / 首次手动保存后记住):实时自动保存(宏 + 旁车)写回此文件;null 表示尚无路径(新录未存),不自动保存
let currentMacroPath: string | null = null;
// 上次已落盘内容的签名:自动保存前比对,内容未变则跳过写盘(避免无意义 IO / 非改动型渲染触发写盘)
let lastPersistedSig = '';
// 元素拾取(通用「取选择器+回调」服务):pendingPick 保存当前这次拾取的消费回调,
// null 表示无进行中的拾取。用途由发起方通过回调决定(本文件 fingerprint 暂不消费,故用 unknown)。
type PickedHandler = (selector: string, fingerprint?: unknown, context?: unknown) => void;
let pendingPick: PickedHandler | null = null;
// 已展开的连续滚动组——按「组首 step 对象引用」记录;默认折叠(不在集合里即折叠)。
// 用对象引用而非下标:step 对象在 splice/push 中保持身份不变,插入/删除/拖拽后仍能命中;
// 加载新宏时整个 steps 数组被替换为新对象,旧记录自动被 GC。
const expandedScrollGroups = new WeakSet<Step>();

// 步骤按「录制来源 URL」分组显示相关状态:
// - stepUrls:每次 renderSteps() 刷新,与 steps 同序对齐,拖拽"同组"判定复用它;
// - collapsedUrlGroups:已折叠的 URL 组(按 URL 字符串记忆,默认展开=不在集合里);加载新宏时清空。
let stepUrls: string[] = [];
const collapsedUrlGroups = new Set<string>();

// ===== 批量标记步骤 → 页面持久多色高亮 =====
// markedColors:被标记的步骤(对象引用)→ 分配的颜色 hex。纯 UI 态,不写进 steps / 宏 JSON /
// 撤销快照 / 自动保存;拖拽排序保对象身份故稳,undo/redo 会 JSON.parse 重建对象致失配 → 那两处 clear()。
const markedColors = new Map<Step, string>();
// 8 色高区分度调色板(轮换分配)。列表行的色点与页面元素 outline 用同一色 → 靠颜色一一对应。
const MARK_PALETTE = ['#ff5a5f', '#2f6df6', '#14b884', '#f59e0b', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16'];

/** 选一个当前未被占用的调色板颜色;全占用则按数量取模轮换复用 */
function pickMarkColor(): string {
    const used = new Set(markedColors.values());
    for (const c of MARK_PALETTE) {
        if (!used.has(c)) return c;
    }
    return MARK_PALETTE[markedColors.size % MARK_PALETTE.length];
}

/** hex(#rrggbb)→ rgba 字符串,用于半透明底色 */
function hexToRgba(hex: string, alpha: number): string {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
    if (!m) return `rgba(255,122,89,${alpha})`;
    return `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},${alpha})`;
}

// ===== 步骤元素上下文(离线 AI 校正选择器)=====
// 录制时抓的 {outerHTML,ancestors,contextHtml} 存这里,按步骤内存字段 `cid` 关联。
// 用 cid+Map(而非 WeakSet/WeakMap 按对象身份):undo/redo 走 JSON.parse 会重建 step 对象,
// 但 cid 是普通字段随之保留,Map 独立于快照,故撤销后仍能查到上下文。cid 保存时从宏 JSON 剥离。
const stepCaptures = new Map<string, StepCapture>();

/** 生成一个内存用的短唯一 id(优先 crypto.randomUUID,不可用时回退) */
function genCid(): string {
    try {
        return crypto.randomUUID();
    } catch {
        return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    }
}

/** 给某步挂上下文:复用已有 cid(如重新点选刷新),否则分配新 cid;空上下文忽略 */
function attachCapture(step: Step, context: unknown): void {
    const cap = context as StepCapture | undefined;
    if (!cap || !cap.outerHTML) {
        return;
    }
    let cid = typeof step.cid === 'string' ? step.cid : undefined;
    if (!cid) {
        cid = genCid();
        step.cid = cid;
    }
    stepCaptures.set(cid, cap);
}

/** 取某步的录制上下文(无则 undefined) */
function captureOf(step: Step): StepCapture | undefined {
    const cid = typeof step.cid === 'string' ? step.cid : undefined;
    return cid ? stepCaptures.get(cid) : undefined;
}

// ===== 步骤撤销/重做(通用快照机制)=====
// 不给每种操作写逆操作,而是在 renderSteps() 顶部自动 diff `steps` 的 JSON:
// 所有改动 steps 的代码都紧跟一次 renderSteps(),非改动型渲染(展开/折叠)不改内容不入栈。
// 天然覆盖一切(现有与未来)步骤操作。会话内内存栈,不持久化。
let undoStack: string[] = []; // 历史快照(JSON 串,存「变更前」状态)
let redoStack: string[] = [];
let lastStepsJson = '[]'; // 上次渲染时 steps 的 JSON
let applyingHistory = false; // 撤销/重做过程中,不再记账
const UNDO_LIMIT = 100;

/** 在 renderSteps() 最顶部调用:侦测 steps 是否变化,变了就把「上一态」压入撤销栈 */
function captureHistoryOnRender(): void {
    if (applyingHistory) {
        return;
    }
    const cur = JSON.stringify(steps);
    if (cur !== lastStepsJson) {
        undoStack.push(lastStepsJson);
        if (undoStack.length > UNDO_LIMIT) {
            undoStack.shift();
        }
        redoStack = []; // 出现新改动 → redo 失效
        lastStepsJson = cur;
    }
}

/** 撤销:恢复上一份 steps 快照 */
function undoSteps(): void {
    if (!undoStack.length) {
        logLocal('没有可撤销的步骤操作。');
        return;
    }
    redoStack.push(lastStepsJson);
    const prev = undoStack.pop() as string;
    applyingHistory = true;
    steps = JSON.parse(prev) as Step[];
    lastStepsJson = prev;
    renderSteps();
    applyingHistory = false;
    // 撤销 JSON.parse 重建了 step 对象,原标记(按对象引用)失配 → 清空并抹掉页面残留高亮
    if (markedColors.size) {
        markedColors.clear();
        void applyBatchHighlights();
    }
    logLocal('已撤销上一步步骤改动。');
}

/** 重做:恢复被撤销掉的 steps 快照 */
function redoSteps(): void {
    if (!redoStack.length) {
        logLocal('没有可重做的步骤操作。');
        return;
    }
    undoStack.push(lastStepsJson);
    const next = redoStack.pop() as string;
    applyingHistory = true;
    steps = JSON.parse(next) as Step[];
    lastStepsJson = next;
    renderSteps();
    applyingHistory = false;
    // 同 undo:对象重建致标记失配,清空并抹掉页面残留高亮
    if (markedColors.size) {
        markedColors.clear();
        void applyBatchHighlights();
    }
    logLocal('已重做步骤改动。');
}

// ===== 日志 =====
function appendLog(message: string, level: 'info' | 'error', time?: string): void {
    const p2 = (n: number): string => String(n).padStart(2, '0');
    const d = new Date();
    const t =
        time ??
        `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    const line = document.createElement('div');
    line.className = level === 'error' ? 'log-error' : 'log-info';
    line.textContent = `[${t}] ${message}`;
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;
}

function logLocal(message: string, level: 'info' | 'error' = 'info'): void {
    appendLog(message, level);
}

/**
 * 复制文本到剪贴板:优先 navigator.clipboard(file:// 安全上下文可用),
 * 失败回退隐藏 textarea + execCommand('copy')。返回是否成功。
 */
async function copyToClipboard(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // 落到下面的 textarea 兜底
    }
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
    } catch {
        return false;
    }
}

// ===== 步骤展示(面向普通用户的「人话」文案) =====
// 步骤行不再直接暴露 CSS/xpath 选择器,而是用录制时已存进 step 的语义指纹
// (fingerprint.text/ariaLabel/tag)+ 值/网址 生成中文短语;原始选择器降级到
// 步骤行的 title 悬停 + 高级模式下的灰字 span(见 createStepLine)。

/** 取步骤的语义指纹对象(松散 Step 上的可选字段),无则 undefined */
function stepFingerprint(step: Step): Record<string, unknown> | undefined {
    const fp = (step as Record<string, unknown>).fingerprint;
    return fp && typeof fp === 'object' ? (fp as Record<string, unknown>) : undefined;
}

/** 元素类别中文(用于人话文案:点击「登录」按钮 / 点击一个链接) */
function elementKind(tag?: string): string {
    switch ((tag || '').toLowerCase()) {
        case 'a':
            return '链接';
        case 'button':
            return '按钮';
        case 'input':
        case 'textarea':
        case 'select':
            return '输入框';
        default:
            return '元素';
    }
}

/**
 * 从语义指纹拼出元素的人话标签:
 * 有可见文字/aria-label → 「下一页」链接 / 「登录」按钮;都没有 → 一个链接 / 一个元素(旧宏兜底)
 */
function elementLabel(fp: Record<string, unknown> | undefined): string {
    const tag = fp && typeof fp.tag === 'string' ? fp.tag : undefined;
    const kind = elementKind(tag);
    const text = fp && typeof fp.text === 'string' ? fp.text.trim() : '';
    const aria = fp && typeof fp.ariaLabel === 'string' ? fp.ariaLabel.trim() : '';
    const label = text || aria;
    if (label) {
        const short = label.length > 24 ? label.slice(0, 24) + '…' : label;
        // 元素类别未知时不缀"元素"避免啰嗦
        return kind === '元素' ? `「${short}」` : `「${short}」${kind}`;
    }
    return `一个${kind}`;
}

/** 常用按键中文化(其余原样) */
function friendlyKey(key: string): string {
    const map: Record<string, string> = {
        Enter: '回车',
        Escape: 'Esc',
        Tab: 'Tab',
        Backspace: '退格',
        Delete: '删除',
        ArrowUp: '↑',
        ArrowDown: '↓',
        ArrowLeft: '←',
        ArrowRight: '→',
        ' ': '空格',
    };
    return map[key] || key;
}

/** 步骤类型图标(便于一眼扫读区分步骤类别) */
function stepIcon(step: Step): string {
    switch (step.type) {
        case 'goto':
            return '🌐';
        case 'click':
            return '🖱️';
        case 'fill':
        case 'press':
            return '⌨️';
        case 'waitForSelector':
        case 'waitForClickable':
        case 'wait-for-load':
            return '⏳';
        case 'pause':
            return '⏸️';
        case 'scroll-bottom':
            return '⬇️';
        case 'scroll':
            return '↕️';
        case 'hover':
            return '👆';
        case 'drag':
            return '✋';
        case 'assert':
            return '✅';
        case 'session':
            return '👥';
        case 'upload':
            return '📎';
        default:
            return '•';
    }
}

/** 步骤人话文案(不含原始选择器);用语义指纹 / 值 / 网址生成 */
function describeStep(step: Step): string {
    const s = step as Record<string, unknown>;
    const fp = stepFingerprint(step);
    switch (step.type) {
        case 'goto':
            return `打开网页 ${friendlyUrl(typeof s.url === 'string' ? s.url : '')}`;
        case 'click':
            return `点击${elementLabel(fp)}`;
        case 'fill': {
            const val = typeof s.value === 'string' ? s.value : '';
            const aria = fp && typeof fp.ariaLabel === 'string' ? fp.ariaLabel.trim() : '';
            return aria ? `在「${aria}」框输入「${val}」` : `输入「${val}」`;
        }
        case 'press':
            return `按下 ${friendlyKey(typeof s.key === 'string' ? s.key : '')} 键`;
        case 'scroll':
            return '滚动页面';
        case 'scroll-bottom':
            return '滚动到页面底部';
        case 'wait-for-load':
            return '等待页面加载完成';
        case 'waitForSelector':
            return `等待${elementLabel(fp)}出现`;
        case 'waitForClickable':
            return `等待${elementLabel(fp)}可以点击`;
        case 'pause':
            return `暂停,等待人工操作${typeof s.reason === 'string' && s.reason ? ':' + s.reason : ''}`;
        case 'hover':
            return `鼠标停在${targetLabel(step)}上`;
        case 'drag': {
            if (typeof s.target === 'string' && s.target) {
                return `把${targetLabel(step)}拖到「${shortSel(s.target)}」`;
            }
            const f = s.from as { x?: number; y?: number } | undefined;
            const t = s.to as { x?: number; y?: number } | undefined;
            return `在${targetLabel(step)}里从 (${f?.x ?? '?'}, ${f?.y ?? '?'}) 拖到 (${t?.x ?? '?'}, ${t?.y ?? '?'})`;
        }
        case 'assert': {
            const name = typeof s.name === 'string' && s.name ? `「${s.name}」` : '';
            const tail = s.onFail === 'continue' ? '(失败也继续)' : '';
            return `检查${name}:${assertExpectedText(step)}${tail}`;
        }
        case 'session':
            return `切换到会话「${typeof s.name === 'string' && s.name ? s.name : 'default'}」`;
        case 'upload': {
            const n = Array.isArray(s.files) ? s.files.length : 0;
            return typeof s.trigger === 'string' && s.trigger
                ? `点「${shortSel(s.trigger)}」上传 ${n} 个文件`
                : `上传 ${n} 个文件到${targetLabel(step)}`;
        }
        default:
            return step.type;
    }
}

/** 步骤的原始定位串(选择器;goto 为完整网址)——仅用于高级模式灰字 span,无则空串 */
function stepSelector(step: Step): string {
    const s = step as Record<string, unknown>;
    if (step.type === 'goto') {
        return typeof s.url === 'string' ? s.url : '';
    }
    return typeof s.selector === 'string' ? s.selector : '';
}

/** 步骤原始技术详情(供步骤行 title 悬停排错);无 selector/url 的步骤返回空串 */
function stepRawDetail(step: Step): string {
    const s = step as Record<string, unknown>;
    const sel = typeof s.selector === 'string' ? s.selector : '';
    switch (step.type) {
        case 'goto':
            return typeof s.url === 'string' ? `goto ${s.url}` : '';
        case 'click':
            return sel ? `click ${sel}` : '';
        case 'fill':
            return sel ? `fill ${sel} = "${typeof s.value === 'string' ? s.value : ''}"` : '';
        case 'press':
            return sel ? `press ${typeof s.key === 'string' ? s.key : ''} @ ${sel}` : '';
        case 'waitForSelector':
            return sel ? `waitForSelector ${sel}` : '';
        case 'waitForClickable':
            return sel ? `waitForClickable ${sel}` : '';
        case 'hover':
        case 'drag':
        case 'assert':
        case 'session':
        case 'upload':
            return JSON.stringify(stripInternal(step));
        default:
            return '';
    }
}

/** 难懂步骤类型的一句话解释(ⓘ 悬停说明);其余类型返回空串 */
function stepHelp(step: Step): string {
    switch (step.type) {
        case 'waitForSelector':
            return '回放到这一步会先等这个元素在页面上出现,再继续下一步——用于等页面数据/内容加载好。';
        case 'waitForClickable':
            return '回放到这一步会等这个元素真正可以点击(不再被遮挡或禁用)再继续,比「等待出现」更严格。';
        case 'wait-for-load':
            return '等整个网页(含图片等资源)全部加载完成后再继续下一步。';
        case 'scroll-bottom':
            return '自动把页面滚到最底部,触发「下拉加载更多」式的内容加载。';
        case 'pause':
            return '回放到这一步会停下来,把浏览器交给你手动操作(如登录/验证码),完成后点「继续」。';
        case 'hover':
            return '把鼠标移到元素上停住,让「移上去才出现」的菜单显示出来,下一步就能点菜单项。';
        case 'drag':
            return '按住鼠标分多步移动再松开,用于拖放卡片、拖滑块、框选范围。';
        case 'assert':
            return '在时限内反复检查页面是否符合期望;不符合就判这次回放失败(或按设置记下来继续跑),并截图到 errors/。';
        case 'session':
            return '之后的步骤在这个会话里执行。每个会话有自己的登录状态(cookie / localStorage),互不影响,可来回切。';
        case 'upload':
            return '把本地文件交给页面的选文件框:直接设给(可隐藏的)文件输入框,或点按钮弹出选文件框后交给它。相对路径按宏文件所在目录。';
        default:
            return '';
    }
}

/** 创建单个步骤行 div(含文本、徽标、右键菜单、拖拽排序),事件均绑定真实下标 i */
function createStepLine(step: Step, i: number): HTMLDivElement {
    const div = document.createElement('div');
    div.className = 'step-line';
    // 序号 + 图标 + 人话文案 + (难懂类型)ⓘ 说明 + (有选择器时)灰字原始选择器。
    // 拆成子元素而非单一 textContent,以便分别控制样式与显隐;原始选择器降级到 title 悬停 + 高级模式灰字。
    const detail = stepRawDetail(step);
    if (detail) {
        div.title = detail; // 悬停显示原始选择器/网址,供排错
    }
    const indexSpan = document.createElement('span');
    indexSpan.className = 'step-index';
    indexSpan.textContent = `${i + 1}.`;
    div.appendChild(indexSpan);
    const iconSpan = document.createElement('span');
    iconSpan.className = 'step-icon';
    iconSpan.textContent = stepIcon(step);
    div.appendChild(iconSpan);
    const textSpan = document.createElement('span');
    textSpan.className = 'step-text';
    textSpan.textContent = describeStep(step);
    div.appendChild(textSpan);
    const help = stepHelp(step);
    if (help) {
        const helpSpan = document.createElement('span');
        helpSpan.className = 'step-help';
        helpSpan.textContent = 'ⓘ';
        helpSpan.title = help; // 一句话解释这步在做什么
        div.appendChild(helpSpan);
    }
    const sel = stepSelector(step);
    if (sel) {
        const selSpan = document.createElement('span');
        selSpan.className = 'step-selector'; // 默认隐藏,勾选「✨ 高级」后 CSS 显出灰字
        selSpan.textContent = sel;
        div.appendChild(selSpan);
    }
    // 有对应页面元素的步骤(点击/填写/等待元素…):加 🔦 可点提示,左键点整行在页面上高亮该元素
    const locSelector = typeof (step as Record<string, unknown>).selector === 'string'
        ? ((step as Record<string, unknown>).selector as string) : '';
    const hasElement = step.type !== 'goto' && (!!locSelector || !!(step as Record<string, unknown>).fingerprint);
    if (hasElement) {
        div.classList.add('has-element');
        const locateSpan = document.createElement('span');
        locateSpan.className = 'step-locate';
        locateSpan.textContent = '🔦';
        locateSpan.title = '点击可跳到并高亮此元素(看一眼)';
        div.appendChild(locateSpan);
        // 📌 标记切换:被标记的步骤在页面上「持久」高亮,多个标记用不同颜色区分
        const pinSpan = document.createElement('span');
        pinSpan.className = 'step-pin';
        pinSpan.textContent = '📌';
        pinSpan.title = '标记此步骤(在页面上持久高亮;多个标记用不同颜色)';
        pinSpan.addEventListener('click', (e) => {
            e.stopPropagation(); // 不冒泡触发整行的 peek
            toggleMark(step);
        });
        div.appendChild(pinSpan);
        const markColor = markedColors.get(step);
        if (markColor) {
            div.classList.add('marked');
            pinSpan.classList.add('on');
            const dot = document.createElement('span');
            dot.className = 'mark-dot';
            dot.style.background = markColor; // 色点=页面元素 outline 同色,靠颜色对应
            div.appendChild(dot);
        }
    }
    // 翻页标记:加高亮 class 与行尾徽标
    if (step.pagination === true) {
        div.classList.add('pagination-marked');
        const badge = document.createElement('span');
        badge.className = 'pagination-badge';
        const pages = typeof step.pageCount === 'number' ? step.pageCount : 1;
        if (step.paginationAppend === true) {
            badge.textContent = pages === 0 ? '加载更多 · 不限次数' : `加载更多 · 共${pages}批`;
        } else {
            badge.textContent = pages === 0 ? '翻页 · 不限页数' : `翻页 · 共${pages}页`;
        }
        div.appendChild(badge);
    }
    // 人工介入暂停步骤:加高亮 class 与行尾徽标
    if (step.type === 'pause') {
        div.classList.add('pause-marked');
        const badge = document.createElement('span');
        badge.className = 'pause-badge';
        badge.textContent = '人工介入';
        div.appendChild(badge);
    }
    // 右键弹出操作菜单
    div.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showStepContextMenu(e.clientX, e.clientY, i);
    });
    // 左键点整行:在录制 webview 里高亮此步骤对应的元素(仅对有元素的步骤生效)
    if (hasElement) {
        div.addEventListener('click', () => {
            if (dragFromIndex !== null) return; // 拖拽中不触发
            void locateStepOnPage(i);
        });
    }
    // 拖拽排序:每一行可上下拖动调整顺序
    div.draggable = true;
    div.dataset.index = String(i);
    div.addEventListener('dragstart', (e) => {
        dragFromIndex = i;
        div.classList.add('dragging');
        if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', String(i)); // 兼容部分浏览器要求有数据才触发 drop
        }
    });
    div.addEventListener('dragover', (e) => {
        e.preventDefault();
        // 跨 URL 组不允许落下:鼠标显示禁止、不画指示线
        if (dragFromIndex !== null && stepUrls[dragFromIndex] !== stepUrls[i]) {
            if (e.dataTransfer) {
                e.dataTransfer.dropEffect = 'none';
            }
            return;
        }
        if (e.dataTransfer) {
            e.dataTransfer.dropEffect = 'move';
        }
        if (dragFromIndex === null || dragFromIndex === i) {
            return; // 拖到自身不显示指示线
        }
        clearDropIndicators();
        const rect = div.getBoundingClientRect();
        const before = e.clientY < rect.top + rect.height / 2;
        div.classList.add(before ? 'drop-before' : 'drop-after');
    });
    div.addEventListener('dragleave', () => {
        div.classList.remove('drop-before', 'drop-after');
    });
    div.addEventListener('drop', (e) => {
        e.preventDefault();
        if (dragFromIndex === null) {
            return;
        }
        // 跨 URL 组落下:拒绝(只能在本组内重排,不能出界)
        if (stepUrls[dragFromIndex] !== stepUrls[i]) {
            return;
        }
        const rect = div.getBoundingClientRect();
        const before = e.clientY < rect.top + rect.height / 2;
        const to = before ? i : i + 1; // 插入到目标行之前/之后
        moveStep(dragFromIndex, to);
    });
    div.addEventListener('dragend', () => {
        div.classList.remove('dragging');
        clearDropIndicators();
        dragFromIndex = null;
    });
    return div;
}

/** 是否为可并入折叠组的滚动步骤(翻页标记的滚动单独成行,避免折叠时隐藏翻页徽标) */
function isGroupableScroll(step: Step): boolean {
    return step.type === 'scroll' && step.pagination !== true;
}

/**
 * 派生每个步骤的"录制来源 URL"(与 steps 同序)。
 * goto 的 url 与其它步骤的 recordedUrl 都更新"当前 URL",其余步骤(手动插入 / 旧宏无戳)向前继承;
 * 空串代表未知来源。旧宏只有 goto 更新,退化为"按 goto 边界分组"。
 */
function computeStepUrls(): string[] {
    const out: string[] = [];
    let cur = '';
    for (const s of steps) {
        if (s.type === 'goto' && typeof (s as { url?: string }).url === 'string') {
            cur = (s as { url?: string }).url ?? cur;
        } else if (typeof s.recordedUrl === 'string' && s.recordedUrl) {
            cur = s.recordedUrl;
        }
        out.push(cur);
    }
    return out;
}

/** URL → 分组标题友好显示:域名+路径,过长截断;解析失败回退原串;空串回退占位 */
function friendlyUrl(u: string): string {
    if (!u) {
        return '(未记录来源)';
    }
    let s: string;
    try {
        const x = new URL(u);
        s = x.hostname + x.pathname;
    } catch {
        s = u;
    }
    return s.length > 48 ? s.slice(0, 48) + '…' : s;
}

/** 创建一个 URL 分组标题行(折叠箭头 + 友好网址 + N步 计数);点击折叠/展开该组 */
function createUrlGroupHead(url: string, count: number, markedCount = 0): HTMLDivElement {
    const head = document.createElement('div');
    head.className = 'url-group-head';
    const collapsed = collapsedUrlGroups.has(url);
    if (collapsed) {
        head.classList.add('collapsed');
    }
    const chevron = document.createElement('span');
    chevron.className = 'url-group-chevron';
    chevron.textContent = collapsed ? '▸' : '▾';
    const label = document.createElement('span');
    label.className = 'url-group-label';
    label.textContent = friendlyUrl(url);
    label.title = url || '(未记录来源)'; // 悬停显示完整 URL
    const cnt = document.createElement('span');
    cnt.className = 'url-group-count';
    cnt.textContent = `${count} 步`;
    head.appendChild(chevron);
    head.appendChild(label);
    head.appendChild(cnt);
    // 本组已标记步骤数:点击跳到该页面(dom-ready 后自动亮出本组标记)
    if (markedCount > 0) {
        const marks = document.createElement('span');
        marks.className = 'url-group-marks';
        marks.textContent = `🔖 ${markedCount}`;
        marks.title = '本组已标记步骤数;点击跳到该页面查看高亮';
        marks.addEventListener('click', (e) => {
            e.stopPropagation(); // 不触发折叠
            if (url) {
                navigateWebview(url);
            }
        });
        head.appendChild(marks);
    }
    head.addEventListener('click', () => {
        if (collapsedUrlGroups.has(url)) {
            collapsedUrlGroups.delete(url);
        } else {
            collapsedUrlGroups.add(url);
        }
        renderSteps();
    });
    return head;
}

/** 把 [start,end) 区间的步骤渲染进 container(含连续滚动折叠);滚动折叠扫描不越出该区间 */
function renderStepRange(container: HTMLElement, start: number, end: number): void {
    let i = start;
    while (i < end) {
        const step = steps[i];
        // 连续滚动折叠:探测从 i 起的连续可分组滚动 [i, gEnd)(上限 end,不跨 URL 组)
        if (isGroupableScroll(step)) {
            let gEnd = i + 1;
            while (gEnd < end && isGroupableScroll(steps[gEnd])) {
                gEnd++;
            }
            const groupLen = gEnd - i;
            if (groupLen >= 2) {
                const expanded = expandedScrollGroups.has(step); // 以组首对象引用为锚
                const scHead = createStepLine(step, i);
                scHead.classList.add('scroll-group-head');
                const toggle = document.createElement('span');
                toggle.className = 'scroll-group-toggle';
                toggle.textContent = expanded ? `收起 ${groupLen} 条 ▴` : `连续滚动 ${groupLen} 条 ▾`;
                toggle.addEventListener('click', (e) => {
                    e.stopPropagation(); // 不触发拖拽等行为
                    if (expanded) {
                        expandedScrollGroups.delete(step);
                    } else {
                        expandedScrollGroups.add(step);
                    }
                    renderSteps();
                });
                scHead.appendChild(toggle);
                container.appendChild(scHead);
                // 展开态:逐条渲染后续滚动子项(缩进、淡色)
                if (expanded) {
                    for (let j = i + 1; j < gEnd; j++) {
                        const sub = createStepLine(steps[j], j);
                        sub.classList.add('scroll-group-item');
                        container.appendChild(sub);
                    }
                }
                i = gEnd;
                continue;
            }
        }
        // 普通步骤(含单条滚动):正常单行渲染
        container.appendChild(createStepLine(steps[i], i));
        i++;
    }
}

function renderSteps(): void {
    captureHistoryOnRender(); // 渲染前记账:steps 相对上次渲染若有变化则压入撤销栈
    stepsEl.innerHTML = '';
    stepUrls = computeStepUrls(); // 刷新拖拽"同组"判定所用的对齐 URL 表
    let i = 0;
    // 按连续同 URL 分块:每块一个 .url-group(标题 + body),body 内再做连续滚动折叠
    while (i < steps.length) {
        const url = stepUrls[i];
        let runEnd = i + 1;
        while (runEnd < steps.length && stepUrls[runEnd] === url) {
            runEnd++;
        }
        const group = document.createElement('div');
        group.className = 'url-group';
        let groupMarked = 0;
        for (let k = i; k < runEnd; k++) {
            if (markedColors.has(steps[k])) groupMarked++;
        }
        group.appendChild(createUrlGroupHead(url, runEnd - i, groupMarked));
        if (collapsedUrlGroups.has(url)) {
            group.classList.add('collapsed');
        } else {
            const body = document.createElement('div');
            body.className = 'url-group-body';
            renderStepRange(body, i, runEnd);
            group.appendChild(body);
        }
        stepsEl.appendChild(group);
        i = runEnd;
    }
    stepCountEl.textContent = String(steps.length);
    // 统一自动保存切入点:任何改动 steps 的操作都紧跟一次 renderSteps();签名去重挡掉非改动型渲染
    scheduleAutosave();
}

// ===== 步骤拖拽排序 =====
let dragFromIndex: number | null = null;

/** 清除所有步骤行上的拖放指示类 */
function clearDropIndicators(): void {
    stepsEl.querySelectorAll('.drop-before, .drop-after').forEach((el) => {
        el.classList.remove('drop-before', 'drop-after');
    });
}

/** 把第 from 步移动到目标插入位置 to(to 为移除前的目标下标) */
function moveStep(from: number, to: number): void {
    if (from < 0 || from >= steps.length) {
        return;
    }
    const dest = from < to ? to - 1 : to; // 移除后修正目标下标
    if (dest === from) {
        return; // 原地不动
    }
    const [item] = steps.splice(from, 1);
    steps.splice(dest, 0, item);
    renderSteps();
    logLocal(`已将步骤 #${from + 1} 移动到第 ${dest + 1} 步。`);
}

// ===== 步骤右键菜单 =====
let ctxMenuEl: HTMLDivElement | null = null;

function closeStepContextMenu(): void {
    if (ctxMenuEl) {
        ctxMenuEl.remove();
        ctxMenuEl = null;
        document.removeEventListener('mousedown', onDocMouseDownForMenu, true);
        document.removeEventListener('keydown', onKeyDownForMenu, true);
    }
}

function onDocMouseDownForMenu(e: MouseEvent): void {
    if (ctxMenuEl && !ctxMenuEl.contains(e.target as Node)) {
        closeStepContextMenu();
    }
}

function onKeyDownForMenu(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
        closeStepContextMenu();
    }
}

function showStepContextMenu(x: number, y: number, index: number): void {
    closeStepContextMenu();
    const step = steps[index];
    const menu = document.createElement('div');
    menu.className = 'ctx-menu';
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;

    // 验收类步骤:提供「修改此步骤」;检查 / 切换会话不提供翻页标记(翻页序列里放它们没有意义)
    if (ACCEPTANCE_TYPES.includes(step.type)) {
        const target = step;
        menu.appendChild(makeMenuItem('✏️', '修改此步骤', () => {
            openStepForm(x, y, target.type, { ...(target as FormVals) }, (built) => replaceStepInPlace(target, built));
        }));
    }
    // pause 步骤不提供翻页标记(回放主循环会跳过带 pagination 的步骤,二者互斥)
    if (step.type === 'assert' || step.type === 'session') {
        // 不提供翻页标记
    } else if (step.type === 'pause') {
        const editPause = makeMenuItem('✏️', '修改暂停提示文案', () => {
            showPauseReasonInput(menu, index);
        });
        menu.appendChild(editPause);
    } else if (step.pagination === true) {
        // 已标记:提供「修改总页数」与「取消翻页标记」
        const current = typeof step.pageCount === 'number' ? step.pageCount : 1;
        const currentText = current === 0 ? '不限' : String(current);
        const modeText = step.paginationAppend === true ? '加载更多' : '翻页';
        const editItem = makeMenuItem('✏️', `修改翻页设置(当前 ${modeText}·${currentText})`, () => {
            showPageCountInput(menu, index);
        });
        const unmarkItem = makeMenuItem('❌', '取消翻页标记', () => {
            delete steps[index].pagination;
            delete steps[index].pageCount;
            delete steps[index].paginationAppend;
            closeStepContextMenu();
            renderSteps();
            logLocal(`步骤 #${index + 1} 已取消翻页标记。`);
        });
        menu.appendChild(editItem);
        menu.appendChild(unmarkItem);
    } else {
        const markItem = makeMenuItem('🔖', '标记翻页操作', () => {
            showPageCountInput(menu, index);
        });
        menu.appendChild(markItem);
    }

    // 任意步骤都可在其前/后插入人工介入暂停步骤
    menu.appendChild(makeMenuItem('⏸️', '在此前插入暂停', () => {
        insertPause(index);
    }));
    menu.appendChild(makeMenuItem('⏸️', '在此后插入暂停', () => {
        insertPause(index + 1);
    }));
    // 在此后添加「滚动到底部」步骤(用于触发无限滚动懒加载)
    menu.appendChild(makeMenuItem('⬇️', '在此后添加滚动到底部', () => {
        insertScrollBottom(index + 1);
    }));
    // 在此后添加「等待页面加载完成」步骤
    menu.appendChild(makeMenuItem('⏳', '在此后添加等待页面加载完成', () => {
        insertWaitForLoad(index + 1);
    }));
    // 在此后添加「等待元素出现」步骤(在浏览器里点选目标元素)
    menu.appendChild(makeMenuItem('🎯', '在此后添加等待元素出现(点选)', () => {
        const at = index + 1;
        closeStepContextMenu();
        requestPick((selector, fingerprint, context) => insertWaitForSelector(at, selector, fingerprint, context));
    }));
    // 在此后添加「等待元素可点击」步骤(比「出现」更强:等到可交互;点选目标元素)
    menu.appendChild(makeMenuItem('🖱️', '在此后添加等待元素可点击(点选)', () => {
        const at = index + 1;
        closeStepContextMenu();
        requestPick((selector, fingerprint, context) => insertWaitForClickable(at, selector, fingerprint, context));
    }));
    // 验收类步骤:悬停 / 拖动 / 检查 / 切换会话(手工填写,选择器可点选)
    const insertAt = index + 1;
    menu.appendChild(makeMenuItem('👆', '在此后添加悬停…', () => {
        openStepForm(x, y, 'hover', {}, (built) => insertBuiltStep(insertAt, built));
    }));
    menu.appendChild(makeMenuItem('✋', '在此后添加拖动…', () => {
        openStepForm(x, y, 'drag', {}, (built) => insertBuiltStep(insertAt, built));
    }));
    menu.appendChild(makeMenuItem('✅', '在此后添加检查…', () => {
        openStepForm(x, y, 'assert', {}, (built) => insertBuiltStep(insertAt, built));
    }));
    menu.appendChild(makeMenuItem('👥', '在此后切换会话(账号)…', () => {
        openStepForm(x, y, 'session', {}, (built) => insertBuiltStep(insertAt, built));
    }));
    menu.appendChild(makeMenuItem('📎', '在此后添加上传文件…', () => {
        openStepForm(x, y, 'upload', {}, (built) => insertBuiltStep(insertAt, built));
    }));
    // fill 步骤:就地修改要填写的文本内容(无需重录/改 JSON)
    if (step.type === 'fill') {
        menu.appendChild(makeMenuItem('✏️', '修改填写内容', () => {
            showFillValueInput(menu, index);
        }));
    }
    // 仅带选择器的步骤(click/fill/waitForSelector/带 selector 的 press)可「重新点选」修正
    if (typeof step.selector === 'string' && step.selector) {
        const target = step; // 捕获对象引用:拾取异步期间即使排序变化也能定位到正确步骤
        menu.appendChild(makeMenuItem('🎯', '重新点选此步骤的选择器', () => {
            closeStepContextMenu();
            requestPick((selector, fingerprint, context) => {
                const i = steps.indexOf(target);
                if (i < 0) {
                    logLocal('该步骤已不存在,选择器未更新。', 'error');
                    return;
                }
                target.selector = selector;
                // click 步骤的语义指纹须与新选择器同步,否则回放重定位会依据旧元素走偏
                if (target.type === 'click') {
                    target.fingerprint = fingerprint;
                }
                // 刷新该步的录制上下文(重新点选的是新元素/新位置)
                attachCapture(target, context);
                renderSteps();
                logLocal(`步骤 #${i + 1} 的选择器已更新为:${selector}`);
            });
        }));
        // AI 校正此步骤选择器:让 AI 看真实 DOM 上下文重挑更稳定的选择器,实测唯一命中后落地
        const fixTarget = step;
        menu.appendChild(makeMenuItem('🤖', 'AI 校正此步骤选择器', () => {
            closeStepContextMenu();
            const i = steps.indexOf(fixTarget);
            if (i >= 0) {
                void fixStepSelector(i);
            }
        }));
    }
    // 删除当前步骤
    menu.appendChild(makeMenuItem('🗑️', '删除此步骤', () => {
        steps.splice(index, 1);
        closeStepContextMenu();
        renderSteps();
        logLocal(`已删除步骤 #${index + 1}。`);
    }));

    mountCtxMenu(menu);
}

/** 把菜单挂到页面上:登记为当前菜单、夹回视口内、挂「点外面 / Esc 关闭」 */
function mountCtxMenu(menu: HTMLDivElement): void {
    document.body.appendChild(menu);
    ctxMenuEl = menu;
    clampCtxMenu(menu);
    document.addEventListener('mousedown', onDocMouseDownForMenu, true);
    document.addEventListener('keydown', onKeyDownForMenu, true);
}

/** 防止菜单超出视口右/下边界(内容变高后也要再夹一次) */
function clampCtxMenu(menu: HTMLDivElement): void {
    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth) {
        menu.style.left = `${Math.max(0, window.innerWidth - rect.width)}px`;
    }
    if (rect.bottom > window.innerHeight) {
        menu.style.top = `${Math.max(0, window.innerHeight - rect.height)}px`;
    }
}

function makeMenuItem(icon: string, label: string, onClick: () => void): HTMLDivElement {
    const item = document.createElement('div');
    item.className = 'ctx-menu-item';
    const ico = document.createElement('span');
    ico.className = 'ctx-menu-icon';
    ico.textContent = icon;
    const text = document.createElement('span');
    text.textContent = label;
    item.appendChild(ico);
    item.appendChild(text);
    item.addEventListener('click', onClick);
    return item;
}

/** 在菜单内显示总页数输入框(Electron 禁用原生 prompt,故用自定义 DOM) */
function showPageCountInput(menu: HTMLDivElement, index: number): void {
    menu.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'ctx-menu-input';

    const label = document.createElement('div');
    label.className = 'ctx-menu-label';

    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    const existing = typeof steps[index].pageCount === 'number' ? (steps[index].pageCount as number) : 2;
    input.value = String(existing);

    // 追加式勾选:「加载更多」类按钮点了旧行不消失、新行追加在末尾,
    // 勾上后只采本轮新增的行(否则每点一次都会把前几批重采一遍 → 行数 20+40+60 膨胀)。
    const appendWrap = document.createElement('label');
    appendWrap.className = 'ctx-menu-check';
    const appendBox = document.createElement('input');
    appendBox.type = 'checkbox';
    appendBox.checked = steps[index].paginationAppend === true;
    const appendText = document.createElement('span');
    appendText.textContent = '追加式加载更多(旧行不消失,只采新增行)';
    appendWrap.appendChild(appendBox);
    appendWrap.appendChild(appendText);

    // 说明文案随勾选态切换:追加式论「批」(N 批 = 点 N-1 次),整页替换论「页」
    const syncLabel = (): void => {
        label.textContent = appendBox.checked
            ? '采集批数(0 = 不限,点到点不动为止):'
            : '总页数(0 = 不限,翻不动为止):';
    };
    syncLabel();
    appendBox.addEventListener('change', syncLabel);

    const confirm = (): void => {
        // 不能再用 `Number(v) || 1`:那会把用户输入的 0(不限)吃成 1。空/非数字才回落 1。
        const raw = input.value.trim();
        const parsed = Number(raw);
        const n = raw === '' || !Number.isFinite(parsed) ? 1 : Math.max(0, Math.floor(parsed));
        const append = appendBox.checked;
        steps[index].pagination = true;
        steps[index].pageCount = n;
        if (append) {
            steps[index].paginationAppend = true;
        } else {
            delete steps[index].paginationAppend; // 不写 false,保持宏 JSON 干净
        }
        closeStepContextMenu();
        renderSteps();
        const mode = append ? '加载更多(追加式)' : '翻页';
        logLocal(
            n === 0
                ? `步骤 #${index + 1} 已标记为${mode},不限次数(一直到${append ? '点不动' : '翻不动'}为止)。`
                : `步骤 #${index + 1} 已标记为${mode},共采集 ${n} ${append ? '批' : '页'}。`
        );
    };

    const okBtn = document.createElement('button');
    okBtn.textContent = '确定';
    okBtn.addEventListener('click', confirm);

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            confirm();
        }
    });

    wrap.appendChild(label);
    wrap.appendChild(input);
    wrap.appendChild(okBtn);
    wrap.appendChild(appendWrap);
    menu.appendChild(wrap);
    input.focus();
    input.select();
}

/** 在菜单内显示暂停提示文案输入框 */
function showPauseReasonInput(menu: HTMLDivElement, index: number): void {
    menu.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'ctx-menu-input';

    const label = document.createElement('div');
    label.className = 'ctx-menu-label';
    label.textContent = '暂停提示文案(可留空):';

    const input = document.createElement('input');
    input.type = 'text';
    input.style.width = '180px';
    input.value = typeof steps[index].reason === 'string' ? (steps[index].reason as string) : '';

    const confirm = (): void => {
        const reason = input.value.trim();
        if (reason) {
            steps[index].reason = reason;
        } else {
            delete steps[index].reason;
        }
        closeStepContextMenu();
        renderSteps();
        logLocal(`步骤 #${index + 1} 暂停提示已更新。`);
    };

    const okBtn = document.createElement('button');
    okBtn.textContent = '确定';
    okBtn.addEventListener('click', confirm);

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            confirm();
        }
    });

    wrap.appendChild(label);
    wrap.appendChild(input);
    wrap.appendChild(okBtn);
    menu.appendChild(wrap);
    input.focus();
    input.select();
}

/** 在菜单内显示 fill 步骤的填写内容输入框 */
function showFillValueInput(menu: HTMLDivElement, index: number): void {
    menu.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'ctx-menu-input';

    const label = document.createElement('div');
    label.className = 'ctx-menu-label';
    label.textContent = '填写内容:';

    const input = document.createElement('input');
    input.type = 'text';
    input.style.width = '180px';
    input.value = typeof steps[index].value === 'string' ? (steps[index].value as string) : '';

    const confirm = (): void => {
        steps[index].value = input.value; // 不 trim:保留用户输入原样;允许空串
        closeStepContextMenu();
        renderSteps();
        logLocal(`步骤 #${index + 1} 填写内容已更新。`);
    };

    const okBtn = document.createElement('button');
    okBtn.textContent = '确定';
    okBtn.addEventListener('click', confirm);

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            confirm();
        }
    });

    wrap.appendChild(label);
    wrap.appendChild(input);
    wrap.appendChild(okBtn);
    menu.appendChild(wrap);
    input.focus();
    input.select();
}

// ===== 验收类步骤(悬停 / 拖动 / 检查 / 切换会话)的手工添加与修改 =====

const ACCEPTANCE_TYPES = ['hover', 'drag', 'assert', 'session', 'upload'];

/** 表单值:文本框 / 下拉为字符串,勾选框为布尔 */
type FormVals = Record<string, unknown>;

interface StepFormField {
    key: string;
    label: string;
    kind: 'text' | 'number' | 'select' | 'checkbox' | 'textarea';
    /** 多行文本旁带「📁 选文件」按钮,选中的绝对路径一行一个追加进去 */
    filePick?: boolean;
    options?: Array<[string, string]>;
    placeholder?: string;
    /** 带「🎯 点选」按钮:在页面上点元素填入选择器 */
    pick?: boolean;
    /** 只在满足条件时显示(随下拉变化实时刷新) */
    showIf?: (v: FormVals) => boolean;
}

interface StepFormSpec {
    title: string;
    fields: StepFormField[];
    /** 把步骤对象展开成表单初值 */
    toForm: (step: FormVals) => FormVals;
    /** 由表单值组装步骤;缺必填项返回错误文案 */
    build: (v: FormVals) => Step | string;
}

const ASSERT_CHECK_OPTIONS: Array<[string, string]> = [
    ['exists', '元素存在'],
    ['notExists', '元素不存在'],
    ['textEquals', '文字等于'],
    ['textContains', '文字包含'],
    ['textMatches', '文字匹配正则'],
    ['attrEquals', '属性等于'],
    ['count', '元素个数等于'],
    ['urlContains', '网址包含'],
];

/** 选择器截短显示 */
function shortSel(sel: string): string {
    return sel.length > 40 ? sel.slice(0, 40) + '…' : sel;
}

/** 步骤目标元素的人话:有指纹文字用指纹,否则显示截短的选择器 */
function targetLabel(step: Step): string {
    const fp = stepFingerprint(step);
    const text = fp && typeof fp.text === 'string' ? fp.text.trim() : '';
    const aria = fp && typeof fp.ariaLabel === 'string' ? fp.ariaLabel.trim() : '';
    if (text || aria) {
        return elementLabel(fp);
    }
    const sel = typeof step.selector === 'string' ? step.selector : '';
    return sel ? `「${shortSel(sel)}」` : '一个元素';
}

/** 检查步骤「期望什么」的人话 */
function assertExpectedText(step: Step): string {
    const sel = typeof step.selector === 'string' ? `「${shortSel(step.selector)}」` : '';
    const v = typeof step.value === 'string' ? step.value.trim() : '';
    switch (step.check) {
        case 'exists':
            return `${sel}存在`;
        case 'notExists':
            return `${sel}不存在`;
        case 'textEquals':
            return `${sel}文字等于「${v}」`;
        case 'textContains':
            return `${sel}文字包含「${v}」`;
        case 'textMatches':
            return `${sel}文字匹配 /${typeof step.value === 'string' ? step.value : ''}/`;
        case 'attrEquals':
            return `${sel}的 ${typeof step.attr === 'string' ? step.attr : '?'} 等于「${v}」`;
        case 'count':
            return `${sel}共 ${typeof step.count === 'number' ? step.count : '?'} 个`;
        case 'urlContains':
            return `网址包含「${v}」`;
        default:
            return String(step.check ?? '?');
    }
}

/** 表单值取字符串(去首尾空白) */
function fv(v: FormVals, key: string): string {
    const x = v[key];
    return typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : '';
}

/** 表单值取数字;空返回 undefined,非数字返回 NaN */
function fnum(v: FormVals, key: string): number | undefined {
    const t = fv(v, key);
    return t === '' ? undefined : Number(t);
}

/** 各验收步骤的表单定义 */
function stepFormSpec(type: string): StepFormSpec | null {
    const timeoutField: StepFormField = {
        key: 'timeout',
        label: '等元素最多(毫秒)',
        kind: 'number',
        placeholder: '空 = 用全局超时',
    };
    switch (type) {
        case 'hover':
            return {
                title: '👆 悬停',
                fields: [
                    { key: 'selector', label: '要悬停的元素', kind: 'text', pick: true, placeholder: '如 [data-test="more"]' },
                    { key: 'duration', label: '停留(毫秒)', kind: 'number', placeholder: '500' },
                    timeoutField,
                ],
                toForm: (st) => ({ ...st }),
                build: (v) => {
                    const selector = fv(v, 'selector');
                    if (!selector) return '请填要悬停的元素选择器。';
                    const step: Step = { type: 'hover', selector };
                    const duration = fnum(v, 'duration');
                    if (duration !== undefined) {
                        if (!(duration >= 0)) return '停留时长要是不小于 0 的数字。';
                        step.duration = Math.floor(duration);
                    }
                    const timeout = fnum(v, 'timeout');
                    if (timeout !== undefined) {
                        if (!(timeout > 0)) return '超时要是大于 0 的数字。';
                        step.timeout = Math.floor(timeout);
                    }
                    return step;
                },
            };
        case 'drag': {
            const inside = (v: FormVals): boolean => fv(v, 'mode') === 'inside';
            return {
                title: '✋ 拖动',
                fields: [
                    {
                        key: 'mode',
                        label: '拖动方式',
                        kind: 'select',
                        options: [
                            ['element', '从元素 A 拖到元素 B'],
                            ['inside', '在一个元素内按坐标拖'],
                        ],
                    },
                    { key: 'selector', label: '元素 A / 拖动所在元素', kind: 'text', pick: true },
                    { key: 'target', label: '元素 B(放到哪)', kind: 'text', pick: true, showIf: (v) => !inside(v) },
                    { key: 'fromX', label: '起点 X(相对左上角)', kind: 'number', showIf: inside },
                    { key: 'fromY', label: '起点 Y', kind: 'number', showIf: inside },
                    { key: 'toX', label: '终点 X', kind: 'number', showIf: inside },
                    { key: 'toY', label: '终点 Y', kind: 'number', showIf: inside },
                    { key: 'steps', label: '分几步移动', kind: 'number', placeholder: '20' },
                    timeoutField,
                ],
                toForm: (st) => {
                    const f = (st.from ?? {}) as { x?: number; y?: number };
                    const t = (st.to ?? {}) as { x?: number; y?: number };
                    return {
                        ...st,
                        mode: typeof st.target === 'string' && st.target ? 'element' : st.from ? 'inside' : 'element',
                        fromX: f.x ?? '',
                        fromY: f.y ?? '',
                        toX: t.x ?? '',
                        toY: t.y ?? '',
                    };
                },
                build: (v) => {
                    const selector = fv(v, 'selector');
                    if (!selector) return '请填元素 A(或拖动所在元素)的选择器。';
                    const step: Step = { type: 'drag', selector };
                    if (inside(v)) {
                        const nums = ['fromX', 'fromY', 'toX', 'toY'].map((k) => fnum(v, k));
                        if (nums.some((n) => n === undefined || !Number.isFinite(n))) {
                            return '元素内拖动要填齐起点和终点的 X、Y。';
                        }
                        const [x1, y1, x2, y2] = nums as number[];
                        step.from = { x: x1, y: y1 };
                        step.to = { x: x2, y: y2 };
                    } else {
                        const target = fv(v, 'target');
                        if (!target) return '请填元素 B(放到哪)的选择器。';
                        step.target = target;
                    }
                    const n = fnum(v, 'steps');
                    if (n !== undefined) {
                        if (!(n >= 2)) return '移动步数至少 2。';
                        step.steps = Math.floor(n);
                    }
                    const timeout = fnum(v, 'timeout');
                    if (timeout !== undefined) {
                        if (!(timeout > 0)) return '超时要是大于 0 的数字。';
                        step.timeout = Math.floor(timeout);
                    }
                    return step;
                },
            };
        }
        case 'assert': {
            const c = (v: FormVals): string => fv(v, 'check');
            const macroMode = macroAssertOnFail === 'continue' ? '继续跑' : '停下';
            return {
                title: '✅ 检查',
                fields: [
                    { key: 'name', label: '名字(可空)', kind: 'text', placeholder: '报告里显示' },
                    { key: 'check', label: '检查什么', kind: 'select', options: ASSERT_CHECK_OPTIONS },
                    { key: 'selector', label: '元素', kind: 'text', pick: true, showIf: (v) => c(v) !== 'urlContains' },
                    { key: 'attr', label: '属性名', kind: 'text', placeholder: '如 data-state', showIf: (v) => c(v) === 'attrEquals' },
                    {
                        key: 'value',
                        label: '期望值',
                        kind: 'text',
                        placeholder: '首尾空白会被忽略',
                        showIf: (v) => ['textEquals', 'textContains', 'textMatches', 'attrEquals', 'urlContains'].includes(c(v)),
                    },
                    { key: 'flags', label: '正则标志', kind: 'text', placeholder: '如 i(可空)', showIf: (v) => c(v) === 'textMatches' },
                    { key: 'count', label: '期望个数', kind: 'number', showIf: (v) => c(v) === 'count' },
                    {
                        key: 'visibleOnly',
                        label: '只算看得见的元素',
                        kind: 'checkbox',
                        showIf: (v) => ['exists', 'notExists', 'count'].includes(c(v)),
                    },
                    { key: 'timeout', label: '最多等(毫秒)', kind: 'number', placeholder: '5000' },
                    {
                        key: 'onFail',
                        label: '这条失败后',
                        kind: 'select',
                        options: [
                            ['', `跟随整个宏(${macroMode})`],
                            ['stop', '停下回放'],
                            ['continue', '记下失败,继续跑'],
                        ],
                    },
                    { key: '__macroContinue', label: '整个宏默认:检查失败也继续跑', kind: 'checkbox' },
                ],
                toForm: (st) => ({
                    check: 'exists',
                    ...st,
                    visibleOnly: st.visibleOnly !== false,
                    onFail: typeof st.onFail === 'string' ? st.onFail : '',
                    __macroContinue: macroAssertOnFail === 'continue',
                }),
                build: (v) => {
                    const check = c(v);
                    const step: Step = { type: 'assert', check };
                    const name = fv(v, 'name');
                    if (name) step.name = name;
                    if (check !== 'urlContains') {
                        const selector = fv(v, 'selector');
                        if (!selector) return '请填要检查的元素选择器。';
                        step.selector = selector;
                    }
                    if (check === 'attrEquals') {
                        const attr = fv(v, 'attr');
                        if (!attr) return '请填属性名。';
                        step.attr = attr;
                    }
                    if (['textEquals', 'textContains', 'textMatches', 'attrEquals', 'urlContains'].includes(check)) {
                        // 期望值保留原样(回放时比较前会去首尾空白);正则不去空白
                        const raw = typeof v.value === 'string' ? v.value : '';
                        if (check === 'textMatches') {
                            const flags = fv(v, 'flags');
                            try {
                                new RegExp(raw, flags);
                            } catch (e) {
                                return '正则写法有误:' + (e as Error).message;
                            }
                            if (flags) step.flags = flags;
                        }
                        step.value = raw;
                    }
                    if (check === 'count') {
                        const n = fnum(v, 'count');
                        if (n === undefined || !(n >= 0)) return '请填期望个数(不小于 0 的整数)。';
                        step.count = Math.floor(n);
                    }
                    if (['exists', 'notExists', 'count'].includes(check) && v.visibleOnly === false) {
                        step.visibleOnly = false;
                    }
                    const timeout = fnum(v, 'timeout');
                    if (timeout !== undefined) {
                        if (!(timeout > 0)) return '超时要是大于 0 的数字。';
                        step.timeout = Math.floor(timeout);
                    }
                    const onFail = fv(v, 'onFail');
                    if (onFail === 'stop' || onFail === 'continue') step.onFail = onFail;
                    // 宏级设置随这张表单一起改(不写进步骤本身)
                    macroAssertOnFail = v.__macroContinue === true ? 'continue' : undefined;
                    return step;
                },
            };
        }
        case 'upload': {
            const viaTrigger = (v: FormVals): boolean => fv(v, 'mode') === 'trigger';
            return {
                title: '📎 上传文件',
                fields: [
                    {
                        key: 'mode',
                        label: '上传方式',
                        kind: 'select',
                        options: [
                            ['input', '直接设给文件输入框(可隐藏)'],
                            ['trigger', '点按钮弹出选文件框'],
                        ],
                    },
                    {
                        key: 'selector',
                        label: '文件输入框',
                        kind: 'text',
                        placeholder: '如 input[type=file]',
                        showIf: (v) => !viaTrigger(v),
                    },
                    {
                        key: 'trigger',
                        label: '会弹框的按钮',
                        kind: 'text',
                        pick: true,
                        showIf: viaTrigger,
                    },
                    {
                        key: 'files',
                        label: '文件(一行一个)',
                        kind: 'textarea',
                        filePick: true,
                        placeholder: '绝对路径,或相对宏文件所在目录',
                    },
                    timeoutField,
                ],
                toForm: (st) => ({
                    ...st,
                    mode: typeof st.trigger === 'string' && st.trigger ? 'trigger' : 'input',
                    files: Array.isArray(st.files) ? (st.files as unknown[]).filter((f) => typeof f === 'string').join('\n') : '',
                }),
                build: (v) => {
                    const files = (typeof v.files === 'string' ? v.files : '')
                        .split(/\r?\n/)
                        .map((l) => l.trim())
                        .filter(Boolean);
                    if (files.length === 0) return '请至少填一个要上传的文件。';
                    const step: Step = { type: 'upload', files };
                    if (viaTrigger(v)) {
                        const trigger = fv(v, 'trigger');
                        if (!trigger) return '请填点了会弹出选文件框的按钮选择器。';
                        step.trigger = trigger;
                    } else {
                        const selector = fv(v, 'selector');
                        if (!selector) return '请填文件输入框的选择器。';
                        step.selector = selector;
                    }
                    const timeout = fnum(v, 'timeout');
                    if (timeout !== undefined) {
                        if (!(timeout > 0)) return '超时要是大于 0 的数字。';
                        step.timeout = Math.floor(timeout);
                    }
                    return step;
                },
            };
        }
        case 'session':
            return {
                title: '👥 切换会话(账号)',
                fields: [
                    { key: 'name', label: '会话名字', kind: 'text', placeholder: 'default = 开始时的会话' },
                    { key: 'url', label: '新建时先打开(可空)', kind: 'text', placeholder: 'https://…' },
                ],
                toForm: (st) => ({ ...st }),
                build: (v) => {
                    const name = fv(v, 'name') || 'default';
                    const step: Step = { type: 'session', name };
                    const url = fv(v, 'url');
                    if (url) step.url = url;
                    return step;
                },
            };
        default:
            return null;
    }
}

/**
 * 在 (x, y) 打开某类步骤的表单(替换掉当前菜单)。init 为步骤对象(修改)或空对象(新增)。
 * 「🎯 点选」会暂时关掉表单进入拾取,选中后带着已填内容在原处重新打开。
 */
function openStepForm(
    x: number,
    y: number,
    type: string,
    init: FormVals,
    onSave: (built: Step, context?: unknown) => void,
    initIsFormVals = false,
    pickedContext?: unknown
): void {
    const spec = stepFormSpec(type);
    if (!spec) {
        return;
    }
    closeStepContextMenu();
    const vals: FormVals = initIsFormVals ? init : spec.toForm(init);
    let context = pickedContext; // 点选时抓到的元素上下文(供离线 AI 校正)
    const menu = document.createElement('div');
    menu.className = 'ctx-menu step-form';
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    const wrap = document.createElement('div');
    wrap.className = 'ctx-menu-input';
    const title = document.createElement('div');
    title.className = 'ctx-menu-label';
    title.textContent = spec.title;
    wrap.appendChild(title);

    const rows: Array<{ field: StepFormField; row: HTMLElement }> = [];
    const refresh = (): void => {
        for (const { field, row } of rows) {
            row.hidden = !!field.showIf && !field.showIf(vals);
        }
        clampCtxMenu(menu);
    };
    for (const field of spec.fields) {
        const row = document.createElement('div');
        row.className = 'step-form-row';
        const label = document.createElement('span');
        label.className = 'step-form-label';
        label.textContent = field.label;
        if (field.kind === 'checkbox') {
            const lab = document.createElement('label');
            lab.className = 'ctx-menu-check';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = vals[field.key] === true;
            box.addEventListener('change', () => {
                vals[field.key] = box.checked;
                refresh();
            });
            const txt = document.createElement('span');
            txt.textContent = field.label;
            lab.appendChild(box);
            lab.appendChild(txt);
            row.appendChild(lab);
        } else if (field.kind === 'select') {
            row.appendChild(label);
            const sel = document.createElement('select');
            for (const [value, text] of field.options ?? []) {
                const opt = document.createElement('option');
                opt.value = value;
                opt.textContent = text;
                sel.appendChild(opt);
            }
            const cur = typeof vals[field.key] === 'string' ? (vals[field.key] as string) : '';
            sel.value = (field.options ?? []).some(([value]) => value === cur) ? cur : (field.options?.[0]?.[0] ?? '');
            vals[field.key] = sel.value;
            sel.addEventListener('change', () => {
                vals[field.key] = sel.value;
                refresh();
            });
            row.appendChild(sel);
        } else if (field.kind === 'textarea') {
            row.appendChild(label);
            const ta = document.createElement('textarea');
            ta.rows = 3;
            ta.spellcheck = false; // 文件路径不需要拼写检查的红波浪线
            const cur = vals[field.key];
            ta.value = typeof cur === 'string' ? cur : '';
            if (field.placeholder) ta.placeholder = field.placeholder;
            ta.addEventListener('input', () => {
                vals[field.key] = ta.value;
            });
            row.appendChild(ta);
            if (field.filePick) {
                const fileBtn = document.createElement('button');
                fileBtn.type = 'button';
                fileBtn.className = 'step-form-pick';
                fileBtn.textContent = '📁';
                fileBtn.title = '从本机选文件(可多选),路径一行一个追加进来';
                fileBtn.addEventListener('click', async () => {
                    const picked = await window.electronAPI.pickUploadFiles();
                    if (picked.length > 0) {
                        const lines = ta.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
                        ta.value = [...lines, ...picked].join('\n');
                        vals[field.key] = ta.value;
                    }
                });
                row.appendChild(fileBtn);
            }
        } else {
            row.appendChild(label);
            const input = document.createElement('input');
            input.type = field.kind === 'number' ? 'number' : 'text';
            const cur = vals[field.key];
            input.value = typeof cur === 'string' || typeof cur === 'number' ? String(cur) : '';
            if (field.placeholder) input.placeholder = field.placeholder;
            input.addEventListener('input', () => {
                vals[field.key] = input.value;
            });
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') save();
            });
            row.appendChild(input);
            if (field.pick) {
                const pickBtn = document.createElement('button');
                pickBtn.type = 'button';
                pickBtn.className = 'step-form-pick';
                pickBtn.textContent = '🎯';
                pickBtn.title = '在页面上点选元素';
                pickBtn.addEventListener('click', () => {
                    closeStepContextMenu();
                    requestPick((selector, _fp, ctx) => {
                        vals[field.key] = selector;
                        // 只有「主元素」的上下文才挂到步骤上(拖动的元素 B 不挂)
                        openStepForm(x, y, type, vals, onSave, true, field.key === 'selector' ? ctx : context);
                    });
                    if (!pendingPick) {
                        // 页面没就绪进不了拾取:把表单原样开回来
                        openStepForm(x, y, type, vals, onSave, true, context);
                    }
                });
                row.appendChild(pickBtn);
            }
        }
        rows.push({ field, row });
        wrap.appendChild(row);
    }

    const err = document.createElement('div');
    err.className = 'step-form-err';
    const btns = document.createElement('div');
    btns.className = 'step-form-btns';
    const okBtn = document.createElement('button');
    okBtn.textContent = '确定';
    okBtn.className = 'ok';
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', () => closeStepContextMenu());
    btns.appendChild(okBtn);
    btns.appendChild(cancelBtn);
    wrap.appendChild(err);
    wrap.appendChild(btns);
    menu.appendChild(wrap);

    function save(): void {
        const built = spec!.build(vals);
        if (typeof built === 'string') {
            err.textContent = built;
            clampCtxMenu(menu);
            return;
        }
        if (context && typeof built.selector === 'string') {
            attachCapture(built, context);
        }
        closeStepContextMenu();
        onSave(built, context);
    }
    okBtn.addEventListener('click', save);

    mountCtxMenu(menu);
    refresh();
    const first = menu.querySelector('input:not([type="checkbox"]), select') as HTMLElement | null;
    first?.focus();
}

/** 把表单组装好的步骤插到 at 位置 */
function insertBuiltStep(at: number, step: Step): void {
    const clamped = Math.max(0, Math.min(at, steps.length));
    steps.splice(clamped, 0, step);
    renderSteps();
    logLocal(`已在第 ${clamped + 1} 步位置添加:${describeStep(step)}`);
}

/** 用表单组装好的步骤就地改写原步骤(保住对象身份、来源 URL;选择器变了就丢弃旧的元素上下文) */
function replaceStepInPlace(target: Step, built: Step): void {
    const i = steps.indexOf(target);
    if (i < 0) {
        logLocal('该步骤已不存在,修改未保存。', 'error');
        return;
    }
    const keepUrl = target.recordedUrl;
    const keepCid = built.cid ?? (built.selector === target.selector ? target.cid : undefined);
    for (const k of Object.keys(target)) {
        delete target[k];
    }
    Object.assign(target, built);
    if (keepUrl !== undefined) target.recordedUrl = keepUrl;
    if (keepCid !== undefined) target.cid = keepCid;
    else delete target.cid;
    renderSteps();
    logLocal(`步骤 #${i + 1} 已修改:${describeStep(target)}`);
}

/** 在指定位置插入一个人工介入暂停步骤 */
function insertPause(at: number): void {
    const clamped = Math.max(0, Math.min(at, steps.length));
    steps.splice(clamped, 0, { type: 'pause' });
    closeStepContextMenu();
    renderSteps();
    logLocal(`已在第 ${clamped + 1} 步位置插入人工介入暂停(可右键修改提示文案)。`);
}

function insertScrollBottom(at: number): void {
    const clamped = Math.max(0, Math.min(at, steps.length));
    steps.splice(clamped, 0, { type: 'scroll-bottom' });
    closeStepContextMenu();
    renderSteps();
    logLocal(`已在第 ${clamped + 1} 步位置添加「滚动到底部」(回放时滚到页面最底部以触发懒加载)。`);
}

function insertWaitForLoad(at: number): void {
    const clamped = Math.max(0, Math.min(at, steps.length));
    steps.splice(clamped, 0, { type: 'wait-for-load' });
    closeStepContextMenu();
    renderSteps();
    logLocal(`已在第 ${clamped + 1} 步位置添加「等待页面加载完成」(回放时等 load 事件后继续)。`);
}

// 进入拾取模式的主窗口 UI:焦点交给录制浏览器、屏蔽其余区域并变暗、显示提示横幅。
function enterPickingUI(): void {
    appEl.classList.add('picking');
    pickHint.classList.add('show');
    // 焦点交给内嵌浏览器(guest),使 ESC-in-guest 也即时可用,并把用户注意力引向浏览器
    try {
        webview.focus();
    } catch {
        // 忽略:焦点仅为体验优化,主窗口级 ESC 兜底仍有效
    }
}

// 退出拾取模式的主窗口 UI(与 enterPickingUI 成对,进入/退出各调一次)。
function exitPickingUI(): void {
    appEl.classList.remove('picking');
    pickHint.classList.remove('show');
}

// 取消进行中的拾取(主窗口有焦点时的 ESC / 横幅按钮路径)。
// 与 picker-result 分支均以 pendingPick 为闸门,幂等安全,不会重复处理。
function cancelPick(): void {
    if (!pendingPick) {
        return;
    }
    pendingPick = null;
    // 通知 preload 清理 guest 高亮/监听(exitPicker(false),不再回传 picker-result)
    try {
        webview.send('toggle-picker', false);
    } catch {
        // 页面已卸载等情况,忽略即可
    }
    if (recording) {
        armRecorder(true);
    }
    exitPickingUI();
    logLocal('已取消元素拾取。');
}

// 通用拾取服务:进入拾取模式,选中元素后把选择器交给发起方登记的回调(用途与拾取解耦)。
function requestPick(onPicked: PickedHandler): void {
    pendingPick = onPicked;
    // 拾取期间临时挂起录制,避免拾取的点击被误录(picker 已 preventDefault,这里再加一层稳妥)
    if (recording) {
        armRecorder(false);
    }
    try {
        webview.send('toggle-picker', true);
    } catch {
        // 页面尚未就绪,回滚状态
        pendingPick = null;
        if (recording) {
            armRecorder(true);
        }
        logLocal('页面尚未就绪,无法进入元素拾取模式。', 'error');
        return;
    }
    enterPickingUI();
    logLocal('拾取模式已开启:请在页面中点击目标元素,按 ESC 取消。');
}

function insertWaitForSelector(at: number, selector: string, fingerprint?: unknown, context?: unknown): void {
    const clamped = Math.max(0, Math.min(at, steps.length));
    // 一并保存语义指纹:供「AI 校正选择器」在旧选择器失效时重定位元素
    const step: Step = { type: 'waitForSelector', selector, ...(fingerprint ? { fingerprint } : {}) };
    attachCapture(step, context); // 拾取时抓的 DOM 上下文,供离线校正
    steps.splice(clamped, 0, step);
    renderSteps();
    logLocal(`已在第 ${clamped + 1} 步位置添加「等待元素出现」:${selector}`);
}

function insertWaitForClickable(at: number, selector: string, fingerprint?: unknown, context?: unknown): void {
    const clamped = Math.max(0, Math.min(at, steps.length));
    const step: Step = { type: 'waitForClickable', selector, ...(fingerprint ? { fingerprint } : {}) };
    attachCapture(step, context);
    steps.splice(clamped, 0, step);
    renderSteps();
    logLocal(`已在第 ${clamped + 1} 步位置添加「等待元素可点击」:${selector}`);
}

function addStep(step: Step, context?: unknown): void {
    attachCapture(step, context); // 录制来的 click/fill 附带的元素上下文
    // 记录来源页面 URL(供步骤列表按 URL 分组);goto 自带 url 不重复打戳
    if (step.type !== 'goto' && !step.recordedUrl) {
        const u = safeGetUrl();
        if (u && u !== 'about:blank') {
            step.recordedUrl = u;
        }
    }
    steps.push(step);
    renderSteps();
    logLocal(`录制步骤 #${steps.length}:${describeStep(step)}`);
}

// ===== 录制 UI 状态 =====
function setRecordingUI(on: boolean): void {
    startBtn.disabled = on;
    stopBtn.disabled = !on;
    recIndicator.textContent = on ? '● 录制中' : '未录制';
    recIndicator.className = on ? 'rec-indicator on' : 'rec-indicator';
    aiFixAllBtn.disabled = on; // 录制中不批量校正(避免改动与录制交织)
    setMacroLibButtonsDisabled(on); // 录制中禁用宏库运行入口
}

function setBusy(busy: boolean): void {
    runBtn.disabled = busy;
    runBtn.textContent = busy ? '运行中…' : '运行宏';
    // 停止按钮与运行按钮相反:运行中可点、空闲禁用;每次切换复位其文案/禁用态
    stopRunBtn.disabled = !busy;
    stopRunBtn.textContent = '停止回放';
    aiFixAllBtn.disabled = busy; // 回放中不批量校正
    setMacroLibButtonsDisabled(busy); // 运行中禁用宏库运行入口,避免叠跑
}

// ===== 运行/停止:runId 与暂停模态框 =====
// 本次运行的 runId(主进程在运行开始时经 macro-run-started 推送),供「停止回放」回传
let activeRunId: number | null = null;
let currentPauseRunId: number | null = null;

// 「停止回放」按钮:向主进程发停止信号(runner.cancel() 会关浏览器打断当前操作)
stopRunBtn.addEventListener('click', () => {
    if (activeRunId === null) {
        return;
    }
    window.electronAPI.stopMacro(activeRunId);
    logLocal('已请求停止回放……');
    // 防重复点:禁用并改文案,待运行结束由 setBusy(false) 复位
    stopRunBtn.disabled = true;
    stopRunBtn.textContent = '停止中…';
});

// 当前被挂起(blocks mode:'hold')的请求:holdId → 请求信息;同时挂起多条时逐条展示/处置
const heldRequests = new Map<number, HeldRequestEvent>();

/**
 * 统一同步暂停 overlay 的显隐:overlay 整体在「处于暂停 OR 有挂起请求」时显示,两区各自独立显隐。
 * 这样「暂停 + 挂起请求」同框(合并展示)、「仅挂起请求」单独显示、「仅暂停」为现状,三种情形统一处理;
 * 且点暂停「继续」后若仍有挂起请求,overlay 不会误关(hold 区续留)。
 */
function syncPauseOverlay(): void {
    const pauseOn = currentPauseRunId !== null;
    const holdOn = heldRequests.size > 0;
    pauseSection.style.display = pauseOn ? 'block' : 'none';
    holdSection.style.display = holdOn ? 'block' : 'none';
    pauseOverlay.classList.toggle('show', pauseOn || holdOn);
}

/** 全选框跟随实际勾选:有行且每行都勾着才算全选 */
function syncHoldSelectAll(): void {
    const boxes = holdListEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-hold-id]');
    holdSelectAll.checked = boxes.length > 0 && Array.from(boxes).every((b) => b.checked);
}

/**
 * 渲染被挂起请求列表:每条一行(勾选框 + 来源徽标 + 方法徽标 + URL + 继续/阻断按钮),命令式重建。
 * 新请求到达 / 单条处置 / 顺序放行每放一条都会重建,故先按 holdId 记下已勾的行、重建后勾回去——
 * 否则用户勾到一半就被清空,点「阻断选中」时什么也没发生。新到的行默认不勾。
 */
function renderHoldList(): void {
    const checkedIds = new Set(
        Array.from(
            holdListEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-hold-id]:checked')
        ).map((b) => Number(b.dataset.holdId))
    );
    holdListEl.innerHTML = '';
    for (const info of heldRequests.values()) {
        const row = document.createElement('div');
        row.className = 'hold-row';

        // 行勾选框:供批量「并发放行 / 阻断选中」收集(dataset 存 holdId)
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'hold-check';
        cb.dataset.holdId = String(info.holdId);
        cb.checked = checkedIds.has(info.holdId);
        cb.addEventListener('change', syncHoldSelectAll);

        // 来源徽标:区分「工具重发」与「真实请求」
        const source = document.createElement('span');
        source.className = info.isResend ? 'hold-source is-resend' : 'hold-source is-real';
        source.textContent = info.isResend ? '重发' : '真实';

        const method = document.createElement('span');
        method.className = 'hold-method';
        method.textContent = info.method;

        const url = document.createElement('span');
        url.className = 'hold-url';
        url.textContent = info.resourceType ? `${info.url}  ·  ${info.resourceType}` : info.url;
        url.title = info.url;

        const actions = document.createElement('div');
        actions.className = 'hold-actions';

        const holdId = info.holdId;
        const runId = info.runId;
        const continueBtn = document.createElement('button');
        continueBtn.className = 'hold-continue';
        continueBtn.textContent = '继续';
        continueBtn.addEventListener('click', () => {
            window.electronAPI.continueRequest(runId, holdId);
            heldRequests.delete(holdId);
            logLocal(`已放行被拦截请求 [${info.method} ${info.url}]`);
            renderHoldList();
            syncPauseOverlay();
        });

        const abortBtn = document.createElement('button');
        abortBtn.className = 'hold-abort';
        abortBtn.textContent = '阻断';
        abortBtn.addEventListener('click', () => {
            window.electronAPI.abortRequest(runId, holdId);
            heldRequests.delete(holdId);
            logLocal(`已阻断被拦截请求 [${info.method} ${info.url}]`);
            renderHoldList();
            syncPauseOverlay();
        });

        actions.append(continueBtn, abortBtn);
        row.append(cb, source, method, url, actions);
        holdListEl.appendChild(row);
    }
    syncHoldSelectAll(); // 新到的未勾行会让全选回到未勾;剩下的全勾着则保持全选
}

/**
 * 批量处置勾选中的被挂起请求:并发放行(continue)或阻断(abort)。
 * 收集 #hold-list 里被勾选行的 holdId,逐个调用现有单条 IPC(fire-and-forget send)——循环即并发,
 * 主进程逐个 resolve 对应 pending promise、各自 route.continue/abort。逐条按钮逻辑不受影响。
 */
function bulkDecideHolds(decision: 'continue' | 'abort'): void {
    const boxes = Array.from(
        holdListEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-hold-id]:checked')
    );
    if (!boxes.length) {
        logLocal('未勾选任何被拦截请求');
        return;
    }
    let n = 0;
    for (const cb of boxes) {
        const holdId = Number(cb.dataset.holdId);
        const info = heldRequests.get(holdId);
        if (!info) {
            continue;
        }
        if (decision === 'continue') {
            window.electronAPI.continueRequest(info.runId, holdId);
        } else {
            window.electronAPI.abortRequest(info.runId, holdId);
        }
        heldRequests.delete(holdId);
        n += 1;
    }
    logLocal(`已${decision === 'continue' ? '并发放行' : '阻断'}选中的 ${n} 条被拦截请求`);
    renderHoldList();
    syncPauseOverlay();
}

/** 顺序放行进行中的定时器(null=未在进行);供停止 / 清空时清理 */
let holdSeqTimer: ReturnType<typeof setTimeout> | null = null;

/** 顺序放行进行中 UI 态:禁用「顺序放行」、启用「停止」(反之复位) */
function setSeqRunning(running: boolean): void {
    holdContinueSeqBtn.disabled = running;
    holdSeqStopBtn.disabled = !running;
}

/**
 * 顺序放行勾选中的被挂起请求:按「间隔(秒)」逐个放行(首条立即,后续每隔 interval 一条),
 * 而非并发一起发。快照选中 holdId,中途已消失/清空的自动跳过(heldRequests 检查)。
 */
function sequentialContinueHolds(): void {
    if (holdSeqTimer !== null) {
        return; // 已在进行,忽略重复点击(用「停止」中断)
    }
    const ids = Array.from(
        holdListEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-hold-id]:checked')
    ).map((cb) => Number(cb.dataset.holdId));
    if (!ids.length) {
        logLocal('未勾选任何被拦截请求');
        return;
    }
    const intervalMs = Math.max(0, Number(holdSeqIntervalInput.value) || 0);
    logLocal(`开始顺序放行 ${ids.length} 条(间隔 ${intervalMs} 毫秒)……`);
    setSeqRunning(true);
    let i = 0;
    const step = (): void => {
        // 跳过中途已消失(被逐条/并发处置或列表清空)的 holdId
        while (i < ids.length && !heldRequests.has(ids[i])) {
            i += 1;
        }
        if (i >= ids.length) {
            holdSeqTimer = null;
            setSeqRunning(false);
            logLocal('顺序放行完成。');
            renderHoldList();
            syncPauseOverlay();
            return;
        }
        const holdId = ids[i];
        i += 1;
        const info = heldRequests.get(holdId);
        if (info) {
            window.electronAPI.continueRequest(info.runId, holdId);
            heldRequests.delete(holdId);
            logLocal(`顺序放行 [${info.method} ${info.url}]`);
            renderHoldList();
            syncPauseOverlay();
        }
        if (i < ids.length) {
            holdSeqTimer = setTimeout(step, intervalMs);
        } else {
            holdSeqTimer = null;
            setSeqRunning(false);
            logLocal('顺序放行完成。');
        }
    };
    step(); // 首条立即放行,后续按间隔
}

/** 停止顺序放行:清定时器、复位按钮,剩余条目保留在列表 */
function stopSequentialHolds(): void {
    if (holdSeqTimer !== null) {
        clearTimeout(holdSeqTimer);
        holdSeqTimer = null;
        logLocal('已停止顺序放行(剩余条目保留在列表)。');
    }
    setSeqRunning(false);
}

function showPauseModal(info: PauseEvent): void {
    currentPauseRunId = info.runId;
    pauseReasonEl.textContent =
        info.reason && info.reason.trim()
            ? info.reason
            : `回放执行到第 ${info.stepIndex + 1} 步,需要人工操作。`;
    syncPauseOverlay();
    logLocal(`回放已暂停(第 ${info.stepIndex + 1} 步),等待人工操作……`);
}

// 关闭暂停区(点「继续」/「停止」):只清暂停态,overlay 是否收起交给 syncPauseOverlay
//(仍有挂起请求时保留 hold 区继续处置)
function hidePauseModal(): void {
    currentPauseRunId = null;
    syncPauseOverlay();
}

/** 收到「请求被挂起」推送:登记并刷新列表 + overlay */
function onRequestHeld(info: HeldRequestEvent): void {
    heldRequests.set(info.holdId, info);
    logLocal(`请求被拦截挂起,等待放行 [${info.method} ${info.url}]`);
    renderHoldList();
    syncPauseOverlay();
}

/** 收到「挂起请求全部清空」推送(回放结束/停止):清空列表 + overlay + 停掉未完成的顺序放行 */
function clearHeldRequests(): void {
    stopSequentialHolds(); // 清掉未完成的顺序放行 timer,防对已清空列表空转
    if (heldRequests.size > 0) {
        heldRequests.clear();
        renderHoldList();
        syncPauseOverlay();
    }
}

/**
 * 通用确认模态框(风格同暂停模态框):填标题/正文并显示,返回 Promise<boolean>。
 * 点「确定」resolve(true),点「取消」/按 ESC resolve(false);仿暂停模态框不点击遮罩关闭。
 */
function confirmDialog(opts: {
    title: string;
    message: string;
    okText?: string;
    cancelText?: string;
}): Promise<boolean> {
    return new Promise((resolve) => {
        confirmTitleEl.textContent = opts.title;
        confirmMessageEl.textContent = opts.message;
        confirmOkBtn.textContent = opts.okText ?? '确定';
        confirmCancelBtn.textContent = opts.cancelText ?? '取消';

        const cleanup = (): void => {
            confirmOverlay.classList.remove('show');
            confirmOkBtn.removeEventListener('click', onOk);
            confirmCancelBtn.removeEventListener('click', onCancel);
            document.removeEventListener('keydown', onKey, true);
        };
        const onOk = (): void => {
            cleanup();
            resolve(true);
        };
        const onCancel = (): void => {
            cleanup();
            resolve(false);
        };
        const onKey = (e: KeyboardEvent): void => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onCancel();
            }
        };

        confirmOkBtn.addEventListener('click', onOk);
        confirmCancelBtn.addEventListener('click', onCancel);
        document.addEventListener('keydown', onKey, true);
        confirmOverlay.classList.add('show');
        confirmOkBtn.focus();
    });
}

pauseContinueBtn.addEventListener('click', () => {
    if (currentPauseRunId !== null) {
        window.electronAPI.resumeMacro(currentPauseRunId);
        logLocal('已点击「继续」,恢复回放。');
    }
    hidePauseModal();
});

// 暂停中「停止回放」:同时发 stop + resume——resume 让 handlePause 返回,
// 主循环下一轮顶部检查 cancelled 抛出干净退出(暂停期间无 Playwright 操作在跑,单靠关 context 不解除等待)
pauseStopBtn.addEventListener('click', () => {
    if (currentPauseRunId !== null) {
        window.electronAPI.stopMacro(currentPauseRunId);
        window.electronAPI.resumeMacro(currentPauseRunId);
        logLocal('已请求停止回放……');
    }
    hidePauseModal();
});

// 被拦截请求:批量「并发放行 / 阻断选中」+ 全选(逐条按钮在 renderHoldList 里各自绑定)
holdContinueSelectedBtn.addEventListener('click', () => bulkDecideHolds('continue'));
holdAbortSelectedBtn.addEventListener('click', () => bulkDecideHolds('abort'));
holdContinueSeqBtn.addEventListener('click', () => sequentialContinueHolds());
holdSeqStopBtn.addEventListener('click', () => stopSequentialHolds());
holdSelectAll.addEventListener('change', () => {
    const checked = holdSelectAll.checked;
    holdListEl
        .querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-hold-id]')
        .forEach((cb) => {
            cb.checked = checked;
        });
});

// ===== webview 操作 =====
function normalizeUrl(input: string): string {
    const v = input.trim();
    if (!v) {
        return '';
    }
    if (/^(https?:|about:|file:)/i.test(v)) {
        return v;
    }
    return 'https://' + v;
}

function safeGetUrl(): string {
    try {
        return webview.getURL();
    } catch {
        return '';
    }
}

function armRecorder(on: boolean): void {
    try {
        webview.send('toggle-recording', on);
    } catch {
        // 页面尚未就绪;dom-ready 时会再次发送
    }
}

// ===== 宏组装 =====
/** 去掉仅内存字段(cid),保证宏 JSON 干净 */
function stripInternal(s: Step): Step {
    const { cid: _cid, ...rest } = s as Step & { cid?: string };
    return rest;
}

function buildMacro(): Macro {
    const name = nameInput.value.trim() || 'untitled-macro';
    // steps 剥掉内存字段 cid(元素上下文进旁车,不入宏 JSON)
    const macro: Macro = { name, version: 1, steps: steps.map(stripInternal) };
    const raw = extractInput.value.trim();
    if (raw) {
        macro.extract = JSON.parse(raw); // 解析失败由调用方捕获
    }
    // 勾选的插件(连同其可配选项,如导出文件名模板)写入 postProcess(随宏保存),回放产出后由主进程依次执行
    const picked = selectedPluginSpecs();
    if (picked.length > 0) {
        macro.postProcess = picked;
    }
    if (macroAssertOnFail) {
        macro.assertOnFail = macroAssertOnFail;
    }
    if (macroBaseDir) {
        macro.baseDir = macroBaseDir;
    }
    return macro;
}

/** 组装与 steps 同序对齐的旁车上下文(供离线 AI 校正);无上下文的步骤为 null */
function buildCaptures(): MacroCaptures {
    return {
        version: 1,
        steps: steps.map((s) => {
            const cap = captureOf(s);
            const selector = typeof s.selector === 'string' ? s.selector : '';
            if (cap && selector) {
                return { type: s.type, selector, capture: cap };
            }
            return null;
        }),
    };
}

/** 加载宏后回挂旁车上下文:清空旧 Map,按同序 + type/selector 一致性校验给命中的步骤分配 cid */
function relinkCaptures(captures: MacroCaptures | null): void {
    stepCaptures.clear();
    if (!captures || !Array.isArray(captures.steps)) {
        return;
    }
    steps.forEach((s, i) => {
        const entry = captures.steps[i];
        if (entry && entry.capture && entry.type === s.type && entry.selector === s.selector) {
            const cid = genCid();
            s.cid = cid;
            stepCaptures.set(cid, entry.capture);
        }
    });
}

// ===== 实时自动保存(宏 + 旁车)=====
// 复用「所有步骤改动都紧跟 renderSteps()」这一统一切入点:renderSteps() 末尾调 scheduleAutosave(),
// debounce 后按签名去重落盘。宏 + 旁车一起写回当前文件(旁车靠下标+type+selector 与宏对齐,只存旁车会错位失效)。
let autosaveTimer: ReturnType<typeof setTimeout> | null = null;

/** 自动保存是否开启(复选框 + 有当前文件路径才生效) */
function autosaveEnabled(): boolean {
    return !!autosaveToggle && autosaveToggle.checked;
}

/** 当前宏 + 旁车的内容签名;提取规则 JSON 非法时 buildMacro 抛错,调用方需 try/catch */
function macroSignature(): string {
    return JSON.stringify([buildMacro(), buildCaptures()]);
}

/** 把「已落盘」基准更新为当前内容(load / 手动保存 / 打开开关后调用,避免随后无谓地再写一遍相同内容) */
function seedPersistedSig(): void {
    try {
        lastPersistedSig = macroSignature();
    } catch {
        lastPersistedSig = '';
    }
}

/** 立即执行一次自动保存(去重后写盘);内容未变或条件不满足则静默跳过 */
async function flushAutosave(): Promise<void> {
    if (!autosaveEnabled() || !currentMacroPath) {
        return;
    }
    let sig: string;
    let macro: Macro;
    let captures: MacroCaptures;
    try {
        macro = buildMacro();
        captures = buildCaptures();
        sig = JSON.stringify([macro, captures]);
    } catch {
        // 提取规则 JSON 非法等:自动保存静默跳过(手动保存会报该错),不刷屏
        return;
    }
    if (sig === lastPersistedSig) {
        return;
    }
    try {
        const saved = await window.electronAPI.persistMacro(macro, captures, currentMacroPath);
        if (saved) {
            lastPersistedSig = sig;
            logLocal(`已自动保存到:${saved}`);
        }
    } catch (e) {
        // 失败不更新 lastPersistedSig,下次改动会重试
        logLocal('自动保存失败:' + (e as Error).message, 'error');
    }
}

/** 安排一次防抖自动保存(合并连续改动为一次写盘) */
function scheduleAutosave(): void {
    if (!autosaveEnabled() || !currentMacroPath) {
        return;
    }
    if (autosaveTimer) {
        clearTimeout(autosaveTimer);
    }
    autosaveTimer = setTimeout(() => {
        autosaveTimer = null;
        void flushAutosave();
    }, 600);
}

// ===== 补抓模式开关 + 运行宏统一入口 =====
// 开关:初值读 localStorage(默认关,同 HTML 的未 checked);切换时存回。
// 只影响「是否复用快照跳过已抓成功的详情项」——快照本身每次回放都会落,不受此开关影响。
const RESUME_LS_KEY = 'macro.resume';
const resumeToggle = byId<HTMLInputElement>('resume-mode');
try {
    resumeToggle.checked = localStorage.getItem(RESUME_LS_KEY) === '1';
} catch {
    // localStorage 不可用:沿用 HTML 默认(未勾选)
}
resumeToggle.addEventListener('change', () => {
    try {
        localStorage.setItem(RESUME_LS_KEY, resumeToggle.checked ? '1' : '0');
    } catch {
        // 忽略存储失败
    }
    logLocal(
        resumeToggle.checked
            ? '已开启补抓模式:下次运行只补上次没抓到的详情项,已成功的直接复用上次结果(不重新打开详情页)。'
            : '已关闭补抓模式:下次运行会完整抓取每一项。'
    );
});

/**
 * **唯一的 runMacro 调用入口**:统一附带 per-run 选项(补抓开关 + 宏文件路径)。
 * 收口而非各调用点分别传参 —— 此前三处(主按钮 / 宏库后台运行 / 宏库批量运行)各自调用,
 * 只改一处就会让另两处静默漏掉新选项。**新增运行入口必须走这里。**
 */
function invokeRunMacro(macro: Macro, filePath?: string | null): Promise<RunResult> {
    return window.electronAPI.runMacro(macro, {
        macroPath: filePath ?? undefined,
        resume: resumeToggle.checked,
    });
}

// 自动保存开关:初值读 localStorage(默认开,同 HTML 的 checked);切换时存回,打开时立即落一次当前状态
const AUTOSAVE_LS_KEY = 'macro.autosave';
try {
    const savedPref = localStorage.getItem(AUTOSAVE_LS_KEY);
    if (savedPref !== null) {
        autosaveToggle.checked = savedPref === '1';
    }
} catch {
    // localStorage 不可用:沿用 HTML 默认 checked
}
autosaveToggle.addEventListener('change', () => {
    try {
        localStorage.setItem(AUTOSAVE_LS_KEY, autosaveToggle.checked ? '1' : '0');
    } catch {
        // 忽略存储失败
    }
    if (autosaveToggle.checked) {
        logLocal('已开启自动保存(改动步骤 / 选择器后自动写回当前文件)。');
        scheduleAutosave(); // 立即落一次当前状态
    } else {
        logLocal('已关闭自动保存(改动需手动点「保存宏」)。');
    }
});

/**
 * 解析「提取规则」框,返回可作为 list-detail 基础的规则对象;不合法返回 null。
 * 接受 mode=list 或 mode=list-detail(两者都含 listSelector + fields,均可作 list-detail 基础);
 * 这样加载本就是 list-detail 的宏后,list-detail 选项与详情入口字段下拉也能正常启用/填充。
 */
function parseValidListRules(): Record<string, unknown> | null {
    const raw = extractInput.value.trim();
    if (!raw) {
        return null;
    }
    try {
        const obj = JSON.parse(raw) as Record<string, unknown>;
        if (
            obj &&
            (obj.mode === 'list' || obj.mode === 'list-detail') &&
            typeof obj.listSelector === 'string' &&
            obj.listSelector.trim() &&
            Array.isArray(obj.fields)
        ) {
            return obj;
        }
    } catch {
        // 解析失败按不合法处理
    }
    return null;
}

// list-detail 选项:无合法 list 规则前提时直接禁用,而非选后报错回退
const aiListDetailOption = aiModeSel.querySelector<HTMLOptionElement>('option[value="list-detail"]')!;
const LIST_DETAIL_LABEL = '列表+点进详情页(list-detail)';

/**
 * 详情页入口字段下拉:仅在 list-detail 模式显示,选项来自现有 list 规则的 fields[].name。
 * 用户选定后由生成流程写入 detailLinkField(取代 AI 生成的 detailLinkSelector)。
 * 刷新时尽量保留当前选中项,避免编辑规则框时选择被重置。
 */
function refreshDetailLinkFieldOptions(): void {
    const isListDetail = aiModeSel.value === 'list-detail';
    aiDetailLinkRow.style.display = isListDetail ? '' : 'none';
    if (!isListDetail) {
        return;
    }
    const base = parseValidListRules();
    const fields = base && Array.isArray(base.fields) ? (base.fields as Array<{ name?: unknown }>) : [];
    const names = fields
        .map((f) => (f && typeof f.name === 'string' ? f.name : ''))
        .filter((n) => n);
    const prev = aiDetailLinkFieldSel.value;
    aiDetailLinkFieldSel.innerHTML = '';
    for (const name of names) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        aiDetailLinkFieldSel.appendChild(opt);
    }
    // 选定优先级:沿用当前选中 → 回显已加载规则里的 detailLinkField → 默认第一项
    const loaded =
        typeof base?.detailLinkField === 'string' ? (base.detailLinkField as string) : '';
    if (prev && names.includes(prev)) {
        aiDetailLinkFieldSel.value = prev;
    } else if (loaded && names.includes(loaded)) {
        aiDetailLinkFieldSel.value = loaded;
    }
}

/** 依据「提取规则」框是否为合法 list 规则,启用/禁用 list-detail 选项 */
function refreshAiModeOptions(): void {
    const ready = parseValidListRules() !== null;
    aiListDetailOption.disabled = !ready;
    aiListDetailOption.textContent = ready
        ? LIST_DETAIL_LABEL
        : `${LIST_DETAIL_LABEL} — 需先配好上面的「采一个列表」`;
    // 前提失效且当前正选中 list-detail 时,回退到 list
    if (!ready && aiModeSel.value === 'list-detail') {
        aiModeSel.value = 'list';
    }
    refreshDetailLinkFieldOptions();
}

// ===== list-action 专属可视化配置区(与「提取规则」JSON 双向同步) =====

/** 行筛选变量(渲染侧,纯数据) */
interface FilterVarRow {
    name: string;
    selector: string;
    scope: 'item' | 'page';
    source: string; // text/html/attr/href/src/exists
    attr: string;
}
/** 行筛选状态(渲染侧) */
interface FilterState {
    match: 'all' | 'any';
    vars: FilterVarRow[];
    conditions: string[];
}

/** 防御式解析 JSON 里的 filter 字段为渲染侧 FilterState;无效返回 null */
function parseFilter(raw: unknown): FilterState | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const f = raw as { match?: unknown; vars?: unknown; conditions?: unknown };
    const conditions = Array.isArray(f.conditions)
        ? f.conditions.filter((c): c is string => typeof c === 'string')
        : [];
    const vars: FilterVarRow[] = [];
    if (Array.isArray(f.vars)) {
        for (const v of f.vars) {
            if (v && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string') {
                const vv = v as {
                    name: string;
                    selector?: unknown;
                    scope?: unknown;
                    source?: unknown;
                    attr?: unknown;
                };
                vars.push({
                    name: vv.name,
                    selector: typeof vv.selector === 'string' ? vv.selector : '',
                    scope: vv.scope === 'page' ? 'page' : 'item',
                    source: typeof vv.source === 'string' ? vv.source : 'text',
                    attr: typeof vv.attr === 'string' ? vv.attr : '',
                });
            }
        }
    }
    return { match: f.match === 'any' ? 'any' : 'all', vars, conditions };
}

/** 从「提取规则」JSON 解析出 list-action 现状(listSelector + 动作 + 行筛选);非 list-action 返回 null */
function parseListActionRules(): {
    listSelector: string;
    actions: NormalizedAction[];
    filter: FilterState | null;
} | null {
    try {
        const raw = extractInput.value.trim();
        if (!raw) {
            return null;
        }
        const cfg = JSON.parse(raw);
        if (!cfg || cfg.mode !== 'list-action') {
            return null;
        }
        const listSelector = typeof cfg.listSelector === 'string' ? cfg.listSelector : '';
        return {
            listSelector,
            actions: normalizeActionSelector(cfg.actionSelector),
            filter: parseFilter(cfg.filter),
        };
    } catch {
        return null;
    }
}

/**
 * 渲染动作级 gate 子编辑器(可折叠):onFilterFail + waitFor + 组合方式 + 条件/变量(复用 renderConditionRow/renderVarRow)。
 * 各控件带专属类名(.la-gate-*),收集时按本动作行子树查找,不与全局行筛选串扰。
 */
function renderGateEditor(action: NormalizedAction): HTMLDetailsElement {
    const details = document.createElement('details');
    details.className = 'la-gate';
    const hasGate = !!(action.filter && action.filter.conditions.some((c) => c.trim()));
    details.open = hasGate;

    const summary = document.createElement('summary');
    summary.textContent = '🔍 动作级筛选(gate,可选)';
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'la-gate-body';

    // 第一行:不满足处置 + 等待选择器
    const opts = document.createElement('div');
    opts.className = 'la-gate-opts';
    const onfailSel = document.createElement('select');
    onfailSel.className = 'la-gate-onfail';
    for (const [val, text] of [['abort', '不满足→中止本行剩余动作'], ['skip', '不满足→仅跳过本动作']] as const) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        onfailSel.appendChild(opt);
    }
    onfailSel.value = action.onFilterFail === 'skip' ? 'skip' : 'abort';
    onfailSel.addEventListener('change', syncListActionToJson);
    const waitInput = document.createElement('input');
    waitInput.type = 'text';
    waitInput.className = 'la-gate-waitfor';
    waitInput.placeholder = '等待出现(可选),如 .modal(等弹窗渲染后再判定)';
    waitInput.value = action.waitFor ?? '';
    waitInput.addEventListener('input', syncListActionToJson);
    // 「等待出现」选择器也支持 🎯 点选(常用于点选弹窗容器)
    const waitPick = document.createElement('button');
    waitPick.className = 'la-pick';
    waitPick.textContent = '🎯';
    waitPick.title = '在页面上点选「等待出现」的元素(如弹窗容器)';
    waitPick.addEventListener('click', () => {
        requestPick((selector) => {
            waitInput.value = selector;
            syncListActionToJson();
        });
    });
    opts.append(onfailSel, waitInput, waitPick);

    // 组合方式(AND/OR)
    const matchRow = document.createElement('div');
    matchRow.className = 'la-gate-matchrow';
    const matchLabel = document.createElement('span');
    matchLabel.textContent = '满足';
    const matchSel = document.createElement('select');
    matchSel.className = 'la-gate-match';
    for (const [val, text] of [['all', '全部条件(AND)'], ['any', '任一条件(OR)']] as const) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        matchSel.appendChild(opt);
    }
    matchSel.value = action.filter?.match === 'any' ? 'any' : 'all';
    matchSel.addEventListener('change', syncListActionToJson);
    const matchTail = document.createElement('span');
    matchTail.textContent = '时才执行本动作';
    matchRow.append(matchLabel, matchSel, matchTail);

    // 条件列表 + 新增按钮
    const condBox = document.createElement('div');
    condBox.className = 'la-gate-conditions';
    for (const c of action.filter?.conditions ?? []) {
        condBox.appendChild(renderConditionRow(c));
    }
    const addCond = document.createElement('button');
    addCond.className = 'la-add';
    addCond.textContent = '＋ 条件';
    addCond.addEventListener('click', () => condBox.appendChild(renderConditionRow('')));

    // 变量列表 + 新增按钮(弹窗内取值用 scope=全局)
    const varBox = document.createElement('div');
    varBox.className = 'la-gate-vars';
    for (const v of action.filter?.vars ?? []) {
        varBox.appendChild(renderVarRow(v));
    }
    const addVar = document.createElement('button');
    addVar.className = 'la-add';
    addVar.textContent = '＋ 变量';
    addVar.addEventListener('click', () =>
        varBox.appendChild(renderVarRow({ name: '', selector: '', scope: 'page', source: 'text', attr: '' }))
    );

    body.append(opts, matchRow, condBox, addCond, varBox, addVar);
    details.appendChild(body);
    return details;
}

/** 渲染一行动作编辑控件(选择器输入 + scope 下拉 + 🎯点选 + 🧹收尾勾选 + ✖删除 + 动作级 gate 折叠区) */
function renderActionRow(action: NormalizedAction): HTMLDivElement {
    const row = document.createElement('div');
    row.className = 'la-row la-action-row';

    // 第一行:选择器 + scope + 点选 + 收尾勾选 + 删除
    const head = document.createElement('div');
    head.className = 'la-action-head';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'la-action-selector';
    input.placeholder = '要点击的按钮选择器,如 button.download';
    input.value = action.selector;
    input.addEventListener('input', syncListActionToJson);

    const scopeSel = document.createElement('select');
    scopeSel.className = 'la-action-scope';
    for (const [val, text] of [['item', '项内'], ['page', '全局']] as const) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        scopeSel.appendChild(opt);
    }
    scopeSel.value = action.scope;
    scopeSel.addEventListener('change', syncListActionToJson);

    const pickBtn = document.createElement('button');
    pickBtn.className = 'la-pick';
    pickBtn.textContent = '🎯 点选';
    pickBtn.title = '在页面上点选此动作的目标元素';
    pickBtn.addEventListener('click', () => {
        requestPick((selector) => {
            input.value = selector;
            syncListActionToJson();
        });
    });

    // 🧹 收尾勾选:标记该动作为本行收尾动作(总会在末尾执行、忽略自身 gate),对标录制「标记翻页操作」
    const finallyLabel = document.createElement('label');
    finallyLabel.className = 'la-action-finally-label';
    finallyLabel.title = '标记为收尾动作:每行总会在末尾执行一次(即使前面中止),常用于关闭弹窗';
    const finallyChk = document.createElement('input');
    finallyChk.type = 'checkbox';
    finallyChk.className = 'la-action-finally';
    finallyChk.checked = action.isFinally ?? false;
    finallyLabel.append(finallyChk, document.createTextNode('🧹 收尾'));

    const delBtn = document.createElement('button');
    delBtn.className = 'la-del';
    delBtn.textContent = '✖';
    delBtn.title = '删除此动作';
    delBtn.addEventListener('click', () => {
        row.remove();
        syncListActionToJson();
    });

    head.append(input, scopeSel, pickBtn, finallyLabel, delBtn);

    // 动作级 gate 折叠区(收尾动作忽略 gate,勾选收尾时隐藏)
    const gate = renderGateEditor(action);
    const syncFinallyUi = (): void => {
        gate.style.display = finallyChk.checked ? 'none' : '';
    };
    syncFinallyUi();
    finallyChk.addEventListener('change', () => {
        syncFinallyUi();
        syncListActionToJson();
    });

    row.append(head, gate);
    return row;
}

/** 用动作数组重建动作行列表 */
function renderActionRows(actions: NormalizedAction[]): void {
    laActionsBox.innerHTML = '';
    for (const a of actions) {
        laActionsBox.appendChild(renderActionRow(a));
    }
}

/** 序列化用的单个动作形态:纯字符串(项内、无 gate/收尾)或带各字段的对象 */
type ActionOut =
    | string
    | {
          selector: string;
          scope?: 'page';
          waitFor?: string;
          filter?: FilterOut;
          onFilterFail?: 'skip';
          finally?: true;
      };

/**
 * 读取可视化区当前所有动作行(过滤空 selector 行),直接产出 JSON 就绪形态。
 * 取简形:项内、无 gate/收尾/waitFor → 裸字符串;否则对象(仅写非缺省字段,减少 JSON 噪音)。
 * 收尾动作忽略 gate,只序列化 selector/scope/finally。
 */
function collectActionRows(): ActionOut[] {
    const rows = Array.from(laActionsBox.querySelectorAll('.la-action-row'));
    const actions: ActionOut[] = [];
    for (const row of rows) {
        const sel = (row.querySelector('.la-action-selector') as HTMLInputElement | null)?.value.trim() ?? '';
        if (!sel) {
            continue;
        }
        const scope = (row.querySelector('.la-action-scope') as HTMLSelectElement | null)?.value === 'page' ? 'page' : 'item';
        const isFinally = (row.querySelector('.la-action-finally') as HTMLInputElement | null)?.checked ?? false;
        // 收尾动作:忽略 gate/waitFor,只保留 selector/scope/finally
        if (isFinally) {
            const out: ActionOut = { selector: sel, finally: true };
            if (scope === 'page') {
                out.scope = 'page';
            }
            actions.push(out);
            continue;
        }
        const waitFor = (row.querySelector('.la-gate-waitfor') as HTMLInputElement | null)?.value.trim() ?? '';
        const condBox = row.querySelector('.la-gate-conditions');
        const varBox = row.querySelector('.la-gate-vars');
        const match = (row.querySelector('.la-gate-match') as HTMLSelectElement | null)?.value === 'any' ? 'any' : 'all';
        const gate = condBox && varBox ? collectFilterIn(condBox, varBox, match) : undefined;
        const onFail = (row.querySelector('.la-gate-onfail') as HTMLSelectElement | null)?.value === 'skip' ? 'skip' : 'abort';
        // 项内 + 无 gate + 无 waitFor → 裸字符串简形
        if (scope === 'item' && !waitFor && !gate) {
            actions.push(sel);
            continue;
        }
        const out: ActionOut = { selector: sel };
        if (scope === 'page') {
            out.scope = 'page';
        }
        if (waitFor) {
            out.waitFor = waitFor;
        }
        if (gate) {
            out.filter = gate;
            if (onFail === 'skip') {
                out.onFilterFail = 'skip';
            }
        }
        actions.push(out);
    }
    return actions;
}

/** 渲染一行筛选条件(布尔表达式输入 + ✖删除) */
function renderConditionRow(cond: string): HTMLDivElement {
    const row = document.createElement('div');
    row.className = 'la-row la-cond-row';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'la-cond-input';
    input.placeholder = '布尔表达式,如 contains(text, "已完成")';
    input.value = cond;
    input.addEventListener('input', syncListActionToJson);

    const delBtn = document.createElement('button');
    delBtn.className = 'la-del';
    delBtn.textContent = '✖';
    delBtn.title = '删除此条件';
    delBtn.addEventListener('click', () => {
        row.remove();
        syncListActionToJson();
    });

    row.append(input, delBtn);
    return row;
}

/** 渲染一行筛选变量(变量名 + 选择器 + scope + 取值方式 + 属性名 + 🎯点选 + ✖删除) */
function renderVarRow(v: FilterVarRow): HTMLDivElement {
    const row = document.createElement('div');
    row.className = 'la-row la-var-row';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'la-var-name';
    nameInput.placeholder = '变量名';
    nameInput.style.flex = '0 0 84px';
    nameInput.value = v.name;
    nameInput.addEventListener('input', syncListActionToJson);

    const selInput = document.createElement('input');
    selInput.type = 'text';
    selInput.className = 'la-var-selector';
    selInput.placeholder = '取值选择器,如 .status(留空取整行)';
    selInput.value = v.selector;
    selInput.addEventListener('input', syncListActionToJson);

    const scopeSel = document.createElement('select');
    scopeSel.className = 'la-var-scope';
    for (const [val, text] of [['item', '项内'], ['page', '全局']] as const) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        scopeSel.appendChild(opt);
    }
    scopeSel.value = v.scope;
    scopeSel.addEventListener('change', syncListActionToJson);

    const sourceSel = document.createElement('select');
    sourceSel.className = 'la-var-source';
    for (const [val, text] of [
        ['text', '文本'],
        ['html', 'HTML'],
        ['attr', '属性'],
        ['href', '链接'],
        ['src', '资源'],
        ['exists', '存在'],
    ] as const) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        sourceSel.appendChild(opt);
    }
    sourceSel.value = v.source;

    const attrInput = document.createElement('input');
    attrInput.type = 'text';
    attrInput.className = 'la-var-attr';
    attrInput.placeholder = '属性名';
    attrInput.style.flex = '0 0 76px';
    attrInput.value = v.attr;
    attrInput.addEventListener('input', syncListActionToJson);
    // 属性名仅在取值方式为「属性」时才有意义,按需显隐
    const syncAttrVisible = (): void => {
        attrInput.style.display = sourceSel.value === 'attr' ? '' : 'none';
    };
    syncAttrVisible();
    sourceSel.addEventListener('change', () => {
        syncAttrVisible();
        syncListActionToJson();
    });

    const pickBtn = document.createElement('button');
    pickBtn.className = 'la-pick';
    pickBtn.textContent = '🎯';
    pickBtn.title = '在页面上点选此变量的取值元素';
    pickBtn.addEventListener('click', () => {
        requestPick((selector) => {
            selInput.value = selector;
            syncListActionToJson();
        });
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'la-del';
    delBtn.textContent = '✖';
    delBtn.title = '删除此变量';
    delBtn.addEventListener('click', () => {
        row.remove();
        syncListActionToJson();
    });

    row.append(nameInput, selInput, scopeSel, sourceSel, attrInput, pickBtn, delBtn);
    return row;
}

/** 用条件数组重建条件行列表 */
function renderConditionRows(conditions: string[]): void {
    laConditionsBox.innerHTML = '';
    for (const c of conditions) {
        laConditionsBox.appendChild(renderConditionRow(c));
    }
}

/** 用变量数组重建变量行列表 */
function renderVarRows(vars: FilterVarRow[]): void {
    laVarsBox.innerHTML = '';
    for (const v of vars) {
        laVarsBox.appendChild(renderVarRow(v));
    }
}

/** 序列化用的行筛选形态(未激活返回 undefined) */
interface FilterOut {
    match: 'all' | 'any';
    vars?: Array<{ name: string; selector: string; scope: 'item' | 'page'; source: string; attr?: string }>;
    conditions: string[];
}

/**
 * 从指定的条件容器 / 变量容器 / 组合方式读取筛选状态并序列化;无非空条件→undefined(不写入 JSON)。
 * 容器化以便全局行筛选与每个动作的 gate 复用同一套收集逻辑,各查各自子树互不串扰。
 */
function collectFilterIn(condBox: Element, varBox: Element, match: 'all' | 'any'): FilterOut | undefined {
    const conditions: string[] = [];
    for (const row of Array.from(condBox.querySelectorAll('.la-cond-row'))) {
        const v = (row.querySelector('.la-cond-input') as HTMLInputElement | null)?.value.trim() ?? '';
        if (v) {
            conditions.push(v);
        }
    }
    // 至少 1 条非空条件才算激活筛选
    if (conditions.length === 0) {
        return undefined;
    }
    const vars: FilterOut['vars'] = [];
    for (const row of Array.from(varBox.querySelectorAll('.la-var-row'))) {
        const name = (row.querySelector('.la-var-name') as HTMLInputElement | null)?.value.trim() ?? '';
        if (!name) {
            continue;
        }
        const selector = (row.querySelector('.la-var-selector') as HTMLInputElement | null)?.value.trim() ?? '';
        const scope = (row.querySelector('.la-var-scope') as HTMLSelectElement | null)?.value === 'page' ? 'page' : 'item';
        const source = (row.querySelector('.la-var-source') as HTMLSelectElement | null)?.value ?? 'text';
        const attr = (row.querySelector('.la-var-attr') as HTMLInputElement | null)?.value.trim() ?? '';
        const out: { name: string; selector: string; scope: 'item' | 'page'; source: string; attr?: string } = {
            name,
            selector,
            scope,
            source,
        };
        // 仅取值方式为属性且填了属性名时才写 attr,减少 JSON 噪音
        if (source === 'attr' && attr) {
            out.attr = attr;
        }
        vars.push(out);
    }
    const filter: FilterOut = { match, conditions };
    if (vars.length) {
        filter.vars = vars;
    }
    return filter;
}

/** 读取全局行筛选(顶层 filter);无非空条件→undefined */
function collectFilter(): FilterOut | undefined {
    return collectFilterIn(laConditionsBox, laVarsBox, laFilterMatch.value === 'any' ? 'any' : 'all');
}

/** 读取当前 JSON 里已有的 actionTimeout(可视化区不编辑它,重建 JSON 时保留) */
function readExistingActionTimeout(): number | undefined {
    try {
        const cfg = JSON.parse(extractInput.value.trim() || '{}');
        if (cfg && cfg.mode === 'list-action' && typeof cfg.actionTimeout === 'number') {
            return cfg.actionTimeout;
        }
    } catch {
        /* 忽略解析失败,视为无 actionTimeout */
    }
    return undefined;
}

/**
 * 把可视化区当前状态序列化写回「提取规则」JSON(JSON 仍是唯一真相源)。
 * 直接 .value= 赋值不触发 input 事件,天然避免「回写→回填」死循环。
 * 序列化取简形:无动作→空串(点列表项本身);单个项内动作→字符串;其余→数组(带 scope 用对象)。
 */
function syncListActionToJson(): void {
    const listSelector = laListSelectorInput.value.trim();
    const actions = collectActionRows();
    // collectActionRows 已按简形/对象逐条决定;此处仅处理整体塌缩:无动作→空串;单个裸字符串→字符串
    let actionSelector: string | ActionOut[];
    if (actions.length === 0) {
        actionSelector = '';
    } else if (actions.length === 1 && typeof actions[0] === 'string') {
        actionSelector = actions[0];
    } else {
        actionSelector = actions;
    }
    const obj: Record<string, unknown> = { mode: 'list-action', listSelector, actionSelector };
    // 保留 JSON 里手填的 actionTimeout(可视化区不编辑它,重建时勿丢——须在覆盖 extractInput 前读旧值)
    const actionTimeout = readExistingActionTimeout();
    if (actionTimeout !== undefined) {
        obj.actionTimeout = actionTimeout;
    }
    // 行筛选:激活(≥1 条非空条件)才写入 filter,否则省略该键
    const filter = collectFilter();
    if (filter) {
        obj.filter = filter;
    }
    extractInput.value = JSON.stringify(obj, null, 4);
    // 联动依赖 JSON 的其它 UI(如 list-detail 选项可用性);不在此回填编辑器,避免打断正在输入的行
    refreshAiModeOptions();
}

/** 回填筛选子区:有 filter 则渲染其条件/变量/组合方式,无则默认一行空条件、零变量 */
function applyFilterToEditor(filter: FilterState | null): void {
    if (filter) {
        laFilterMatch.value = filter.match;
        renderConditionRows(filter.conditions.length ? filter.conditions : ['']);
        renderVarRows(filter.vars);
    } else {
        laFilterMatch.value = 'all';
        renderConditionRows(['']);
        renderVarRows([]);
    }
}

/**
 * 显隐 + 回填 list-action 可视化配置区。
 * 仅 ai-mode=list-action 时显示;显示时若 JSON 已是 list-action 规则则回填动作与筛选,
 * 否则(且编辑区尚空时)初始化一行空动作 + 一行空条件。JSON 解析失败但已有行→保留现状(用户可能正手改 JSON)。
 */
function refreshListActionEditor(): void {
    const isListAction = aiModeSel.value === 'list-action';
    aiListActionRow.style.display = isListAction ? '' : 'none';
    if (!isListAction) {
        return;
    }
    const parsed = parseListActionRules();
    if (parsed) {
        laListSelectorInput.value = parsed.listSelector;
        renderActionRows(parsed.actions.length ? parsed.actions : [{ selector: '', scope: 'item' }]);
        applyFilterToEditor(parsed.filter);
    } else if (laActionsBox.childElementCount === 0) {
        laListSelectorInput.value = '';
        renderActionRows([{ selector: '', scope: 'item' }]);
        applyFilterToEditor(null);
    }
}

// 列表项选择器输入 / 点选
laListSelectorInput.addEventListener('input', syncListActionToJson);
laPickListBtn.addEventListener('click', () => {
    requestPick((selector) => {
        laListSelectorInput.value = selector;
        syncListActionToJson();
    });
});
// 新增一个空动作行
laAddActionBtn.addEventListener('click', () => {
    laActionsBox.appendChild(renderActionRow({ selector: '', scope: 'item' }));
});
// 新增一条空筛选条件(空行不写入 JSON,填内容后经 input 事件同步)
laAddConditionBtn.addEventListener('click', () => {
    laConditionsBox.appendChild(renderConditionRow(''));
});
// 新增一个空筛选变量
laAddVarBtn.addEventListener('click', () => {
    laVarsBox.appendChild(renderVarRow({ name: '', selector: '', scope: 'item', source: 'text', attr: '' }));
});
// 切换筛选条件的组合方式(AND/OR)
laFilterMatch.addEventListener('change', syncListActionToJson);

// 用户手动编辑「提取规则」框时,实时联动 list-detail 选项可用性 + 回填 list-action 编辑器
extractInput.addEventListener('input', () => {
    refreshAiModeOptions();
    refreshListActionEditor();
});
// 切换目标模式时刷新详情入口字段下拉与 list-action 编辑器的显隐/回填
aiModeSel.addEventListener('change', () => {
    refreshDetailLinkFieldOptions();
    refreshListActionEditor();
});

// ===== 按钮事件 =====
openBtn.addEventListener('click', () => {
    const url = normalizeUrl(addressInput.value);
    if (!url) {
        logLocal('请输入网址。', 'error');
        return;
    }
    addressInput.value = url;
    webview.src = url;
    logLocal(`打开网页:${url}`);
    if (recording) {
        addStep({ type: 'goto', url });
    }
});

addressInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        openBtn.click();
    }
});

startBtn.addEventListener('click', () => {
    // 保留现场:不再清空已有步骤,新动作追加到末尾
    const url = safeGetUrl();
    if (url && url !== 'about:blank') {
        // 取已录制步骤中最后一条 goto 的 url,做去重
        let lastGotoUrl: string | undefined;
        for (let i = steps.length - 1; i >= 0; i--) {
            if (steps[i].type === 'goto') {
                lastGotoUrl = (steps[i] as { url?: string }).url;
                break;
            }
        }
        // steps 为空 → 补首个 goto;非空 → 仅当当前页与上次跳转目标不同才补
        if (steps.length === 0 || lastGotoUrl !== url) {
            addStep({ type: 'goto', url });
        }
    }
    recording = true;
    armRecorder(true);
    setRecordingUI(true);
    logLocal('开始录制。请在页面中点击 / 输入 / 回车 / 滚动。');
});

stopBtn.addEventListener('click', () => {
    recording = false;
    armRecorder(false);
    setRecordingUI(false);
    logLocal(`停止录制,共记录 ${steps.length} 个步骤。`);
});

/** 统一处理回放结果的日志反馈(供「运行」按钮与插件面板共用) */
/**
 * 回放后回填步骤来源 URL:把回放引擎记录的每步真实页面 URL 写回缺失 recordedUrl 的步骤,
 * 让旧宏(录制时无来源 URL 戳)跑一次后即可精确按页面分组。只补缺失、不覆盖已有戳与 goto。
 */
function backfillRecordedUrls(urls?: (string | null)[]): void {
    if (!urls || urls.length !== steps.length) {
        return; // 长度不对齐(理论上不会,运行期禁编辑)则不冒险回填
    }
    let changed = 0;
    for (let i = 0; i < steps.length; i += 1) {
        const u = urls[i];
        const s = steps[i];
        if (!u || s.type === 'goto' || s.recordedUrl) {
            continue; // 无 URL / goto 自带 url / 已有戳(新宏)一律跳过
        }
        s.recordedUrl = u;
        changed += 1;
    }
    if (changed > 0) {
        logLocal(`已按回放实际页面回填 ${changed} 个步骤的来源 URL,分组更精确(改动已随自动保存落盘)。`);
        renderSteps(); // 刷新分组;末尾 scheduleAutosave() 自动把 recordedUrl 落盘
    }
}

/** 把每条检查的结果和总结果打到日志区(没有检查步骤就不打) */
function reportAssertions(result: RunResult): void {
    const list = result.assertions ?? [];
    if (list.length === 0) {
        return;
    }
    const failed = list.filter((a) => !a.passed);
    logLocal(
        `验收${result.verdict === 'pass' ? '通过' : '失败'}:检查共 ${list.length} 条,通过 ${list.length - failed.length} 条,失败 ${failed.length} 条。`,
        result.verdict === 'pass' ? 'info' : 'error'
    );
    for (const a of failed) {
        logLocal(`  ✗ ${a.message}${a.screenshot ? ' 截图:' + a.screenshot : ''}`, 'error');
    }
}

function reportRunResult(result: RunResult, opts?: { fromEditor?: boolean }): void {
    const fromEditor = opts?.fromEditor !== false; // 默认视为编辑区自身的宏
    if (result.cancelled) {
        logLocal('回放已被用户停止。');
        return;
    }
    // 无论成功/失败,先把已记录的来源 URL 回填(失败前跑到的步骤也能受益)
    // 后台运行宏库里的别的宏(fromEditor=false)时跳过:回填只针对编辑区当前的宏,否则会污染编辑区
    if (fromEditor) {
        backfillRecordedUrls(result.stepUrls);
    }
    reportAssertions(result);
    if (result.ok) {
        lastRows = result.rows ?? [];
        const dlCount = result.downloads?.length ?? 0;
        if (dlCount > 0) {
            // list-action 等模式:产出是下载文件而非数据行
            logLocal(`运行成功,已下载 ${dlCount} 个文件(已在文件管理器中定位)。`);
        } else {
            logLocal(`运行成功,提取到 ${lastRows.length} 行数据。可点击「导出 Excel」。`);
        }
        // 后处理器结果(如下载后合并 zip 内 excel)逐条提示
        for (const pp of result.postProcessed ?? []) {
            logLocal(`后处理「${pp.type}」:${pp.message}`);
        }
    } else {
        const err = result.error;
        logLocal(
            `运行失败:第 ${(err?.stepIndex ?? -1) + 1} 步(${err?.stepType})` +
                `${err?.selector ? ' selector=' + err.selector : ''}` +
                ` URL=${err?.url ?? '未知'} 原因:${err?.message}`,
            'error'
        );
    }
}

runBtn.addEventListener('click', async () => {
    let macro: Macro;
    try {
        macro = buildMacro();
    } catch (e) {
        logLocal('提取规则不是合法 JSON:' + (e as Error).message, 'error');
        return;
    }
    if (macro.steps.length === 0) {
        logLocal('当前没有任何步骤,请先录制或加载宏。', 'error');
        return;
    }
    setBusy(true);
    logLocal('提交运行宏……(将弹出 Playwright 浏览器窗口)');
    try {
        const result = await invokeRunMacro(macro, currentMacroPath);
        reportRunResult(result);
    } catch (e) {
        logLocal('运行宏异常:' + (e as Error).message, 'error');
    } finally {
        setBusy(false);
        activeRunId = null; // 本次运行结束,清 runId
        hidePauseModal(); // 清理可能残留的暂停模态框(如超时失败返回时)
    }
});

saveBtn.addEventListener('click', async () => {
    let macro: Macro;
    try {
        macro = buildMacro();
    } catch (e) {
        logLocal('提取规则不是合法 JSON,无法保存:' + (e as Error).message, 'error');
        return;
    }
    try {
        // 随宏保存旁车上下文(离线 AI 校正用);宏本体不含 cid/DOM
        const captures = buildCaptures();
        const filePath = await window.electronAPI.saveMacro(macro, captures);
        if (filePath) {
            // 记住路径:此后改动可自动保存回此文件;种子签名避免紧接着再写一遍相同内容
            currentMacroPath = filePath;
            seedPersistedSig();
            logLocal(`宏已保存到:${filePath}`);
            void renderMacroLibrary(); // 新宏即时出现在宏库列表
        }
    } catch (e) {
        logLocal('保存宏失败:' + (e as Error).message, 'error');
    }
});

/** 把已读取的宏应用到编辑区(载入):回显名称/步骤/旁车/提取规则/插件,并追踪文件路径。
 *  供工具栏「加载宏」(弹框)与宏库面板「打开」(按路径)共用。 */
function applyLoadedMacro(loaded: { macro: Macro; captures: MacroCaptures | null; filePath: string }): void {
    const macro = loaded.macro;
    nameInput.value = macro.name ?? '';
    macroAssertOnFail =
        macro.assertOnFail === 'continue' || macro.assertOnFail === 'stop' ? macro.assertOnFail : undefined;
    macroBaseDir = typeof macro.baseDir === 'string' && macro.baseDir ? macro.baseDir : undefined;
    steps = Array.isArray(macro.steps) ? (macro.steps as Step[]) : [];
    collapsedUrlGroups.clear(); // 换宏重置 URL 分组折叠态(集合按 URL 字符串记忆,不随数组替换自动清)
    markedColors.clear(); // 换宏清空标记(relinkCaptures 会重建 cid/对象引用,标记必清)
    // 换宏清空上一个宏残留的 list-action 编辑区 DOM:否则手动切回 list-action 时会被
    // refreshListActionEditor()「已有行则保留」分支误当成用户在编辑而复活旧宏的行
    laActionsBox.innerHTML = '';
    laConditionsBox.innerHTML = '';
    laVarsBox.innerHTML = '';
    // 回挂旁车上下文:按同序对齐 + type/selector 一致性校验,给命中的步骤分配 cid 并入 Map
    relinkCaptures(loaded.captures);
    // 记住来源文件路径:此后改动步骤 / 选择器可自动保存回此文件(宏 + 旁车)
    currentMacroPath = loaded.filePath;
    renderSteps();
    if (macro.extract) {
        extractInput.value = JSON.stringify(macro.extract, null, 4);
        // 目标模式下拉同步成已加载 extract 的模式(让 list-detail 宏加载后即回显该模式)。
        // 须先放宽判定(parseValidListRules 已接受 list-detail)再设值,避免被「不可用即回退」打回。
        const loadedMode = (macro.extract as { mode?: string }).mode;
        if (
            loadedMode === 'single' ||
            loadedMode === 'list' ||
            loadedMode === 'list-detail' ||
            loadedMode === 'list-action'
        ) {
            aiModeSel.value = loadedMode;
        }
        refreshAiModeOptions();
        // 程序化设 aiModeSel.value 不触发 change,须手动刷新 list-action 可视化区:
        // 以目标宏为准——是 list-action 就显示并回填其 JSON,否则藏回 display:none
        refreshListActionEditor();
    } else {
        // 宏无提取规则:显式清空,避免残留 init() 预填的 DEFAULT_EXTRACT;
        // 同时把采集方式下拉复位到默认 list,否则若上一个宏是 list-action,下拉会停在
        // list-action 使 refreshListActionEditor() 误显示一个空的 list-action 编辑区
        extractInput.value = '';
        aiModeSel.value = 'list';
        refreshAiModeOptions();
        refreshListActionEditor();
    }
    // 回显宏里启用的插件勾选
    refreshPluginSelection(macro.postProcess);
    // 种子签名(须在 extract / 插件回显完成后):置基准,防止加载后 renderSteps 排的那次 scheduleAutosave 写一遍相同内容
    seedPersistedSig();
    logLocal(
        `已加载宏「${macro.name}」,${steps.length} 个步骤。` +
            (macro.extract ? ' 已填充提取规则。' : '')
    );

    // 若首步是 goto,顺便在内置浏览器打开,便于查看
    const first = steps[0] as Record<string, unknown> | undefined;
    if (first && first.type === 'goto' && typeof first.url === 'string') {
        addressInput.value = first.url;
        webview.src = first.url;
    }
}

loadBtn.addEventListener('click', async () => {
    let loaded: { macro: Macro; captures: MacroCaptures | null; filePath: string } | null = null;
    try {
        loaded = await window.electronAPI.loadMacro();
    } catch (e) {
        logLocal('加载宏失败:' + (e as Error).message, 'error');
        return;
    }
    if (!loaded) {
        return;
    }
    applyLoadedMacro(loaded);
});

/**
 * 从当前提取规则 JSON 收集字段定义(fields + list-detail 的 detailFields),
 * 供导出按 label/order/hidden/清洗格式 出表;解析失败或无字段返回 undefined(退回历史行为)。
 */
function currentExportFields(): Array<Record<string, unknown>> | undefined {
    try {
        const cfg = JSON.parse(extractInput.value.trim() || '{}') as {
            fields?: unknown[];
            detailFields?: unknown[];
        };
        const fields = Array.isArray(cfg.fields) ? cfg.fields : [];
        const detail = Array.isArray(cfg.detailFields) ? cfg.detailFields : [];
        const all = [...fields, ...detail] as Array<Record<string, unknown>>;
        return all.length > 0 ? all : undefined;
    } catch {
        return undefined;
    }
}

exportBtn.addEventListener('click', async () => {
    if (lastRows.length === 0) {
        logLocal('暂无可导出的数据,请先运行宏并成功提取数据。', 'error');
        return;
    }
    try {
        const filePath = await window.electronAPI.exportExcel(lastRows, currentExportFields());
        if (!filePath) {
            logLocal('已取消导出。');
            return;
        }
        logLocal(`Excel 已导出到:${filePath}`);
    } catch (e) {
        logLocal('导出 Excel 失败:' + (e as Error).message, 'error');
    }
});

// ===== 回放行为档下拉:列出所有档、显示当前档、切换即写回(下次回放生效) =====
const replayProfileSelect = byId<HTMLSelectElement>('replay-profile');

/** 用 {names, active} 重建下拉选项 */
function renderReplayProfiles(info: { names: string[]; active: string }): void {
    replayProfileSelect.innerHTML = '';
    for (const name of info.names) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name === 'default' ? 'default(默认)' : name;
        if (name === info.active) {
            opt.selected = true;
        }
        replayProfileSelect.appendChild(opt);
    }
}

// 启动时拉取档列表填充下拉(失败静默,不阻断)
void (async () => {
    try {
        renderReplayProfiles(await window.electronAPI.getReplayProfiles());
    } catch {
        /* 忽略:配置读取失败不影响主流程 */
    }
})();

replayProfileSelect.addEventListener('change', async () => {
    try {
        const info = await window.electronAPI.setActiveReplayProfile(replayProfileSelect.value);
        renderReplayProfiles(info);
        logLocal(`回放行为档已切换为「${info.active}」,下次回放生效。`);
    } catch (e) {
        logLocal('切换回放行为档失败:' + (e as Error).message, 'error');
    }
});

// ===== 事件钩子:总开关勾选 + 导入 hooks.json(均下次回放生效) =====
const hooksEnabledCheckbox = byId<HTMLInputElement>('hooks-enabled');
const hooksImportBtn = byId<HTMLButtonElement>('hooks-import');

// 启动时回填开关状态(失败静默)
void (async () => {
    try {
        hooksEnabledCheckbox.checked = (await window.electronAPI.getHooksConfig()).enabled;
    } catch {
        /* 忽略 */
    }
})();

hooksEnabledCheckbox.addEventListener('change', async () => {
    try {
        const cfg = await window.electronAPI.setHooksEnabled(hooksEnabledCheckbox.checked);
        hooksEnabledCheckbox.checked = cfg.enabled;
        logLocal(`事件钩子已${cfg.enabled ? '启用' : '禁用'},下次回放生效。`);
    } catch (e) {
        logLocal('切换事件钩子失败:' + (e as Error).message, 'error');
    }
});

hooksImportBtn.addEventListener('click', async () => {
    try {
        const r = await window.electronAPI.importHooksConfig();
        if (r.canceled) {
            return;
        }
        if (r.ok) {
            hooksEnabledCheckbox.checked = r.enabled === true;
            logLocal(`已导入 hooks.json(启用=${r.enabled ? '开' : '关'}),下次回放生效。`);
        } else {
            logLocal('导入 hooks.json 失败:' + (r.error ?? '未知错误'), 'error');
        }
    } catch (e) {
        logLocal('导入 hooks.json 失败:' + (e as Error).message, 'error');
    }
});

// ===== 提取规则面板折叠(默认收起,点标题展开/收起) =====
const extractPanel = byId<HTMLDivElement>('extract-panel');
const extractTitle = byId<HTMLElement>('extract-title');
extractTitle.addEventListener('click', () => {
    extractPanel.classList.toggle('collapsed');
});

// ===== AI 提取面板折叠(点标题展开/收起) =====
const aiPanel = byId<HTMLDivElement>('ai-panel');
const aiTitle = byId<HTMLElement>('ai-title');
aiTitle.addEventListener('click', () => {
    aiPanel.classList.toggle('collapsed');
});

// ===== 录制步骤面板折叠(点标题展开/收起) =====
const stepsPanel = byId<HTMLDivElement>('steps-panel');
const stepsTitle = byId<HTMLElement>('steps-title');
stepsTitle.addEventListener('click', () => {
    stepsPanel.classList.toggle('collapsed');
});

// ===== 插件:可选插件列表(由后端注册表驱动) =====
// 两类分板块渲染:
//   · 后处理器(standalone 缺省 false)→ 附加处理板块「#plugin-list」:复选框(随主「运行」执行)+ 直接运行。
//   · 独立工具(standalone=true,如银行整合/对账)→ 独立工具板块「#tool-list」:只有「运行」按钮,无复选框
//     (输入是人工归集的文件、非宏回放产物,勾选随宏运行无意义)。
const pluginPanel = byId<HTMLDivElement>('plugin-panel');
const pluginTitle = byId<HTMLElement>('plugin-title');
const pluginList = byId<HTMLDivElement>('plugin-list');
const toolPanel = byId<HTMLDivElement>('tool-panel');
const toolTitle = byId<HTMLElement>('tool-title');
const toolList = byId<HTMLDivElement>('tool-list');

pluginTitle.addEventListener('click', () => {
    pluginPanel.classList.toggle('collapsed');
});
toolTitle.addEventListener('click', () => {
    toolPanel.classList.toggle('collapsed');
});

// 独立工具输出目录(全板块 5 工具共用一个;存 localStorage 作 UI 偏好,空=默认 exports)
const toolOutDirEl = byId<HTMLSpanElement>('tool-out-dir');
const toolChooseDirBtn = byId<HTMLButtonElement>('tool-choose-dir');
const toolOpenDirBtn = byId<HTMLButtonElement>('tool-open-dir');
const TOOL_OUTPUT_DIR_KEY = 'toolOutputDir';

/** 取当前配置的独立工具输出目录(空=用默认 exports) */
function getToolOutputDir(): string {
    try {
        return localStorage.getItem(TOOL_OUTPUT_DIR_KEY) || '';
    } catch {
        return '';
    }
}

/** 刷新输出目录显示:有自定义值显示该路径,否则取主进程默认 exports 绝对路径显示 */
async function refreshToolOutputDir(): Promise<void> {
    const dir = getToolOutputDir();
    if (dir) {
        toolOutDirEl.textContent = dir;
        toolOutDirEl.title = dir;
        return;
    }
    try {
        const def = await window.electronAPI.getExportsDir();
        toolOutDirEl.textContent = def || '默认导出目录(exports/)';
        toolOutDirEl.title = def ? '未设置,产物落到默认导出目录:' + def : '';
    } catch {
        toolOutDirEl.textContent = '默认导出目录(exports/)';
    }
}

toolChooseDirBtn.addEventListener('click', async () => {
    const dir = await window.electronAPI.chooseOutputDir();
    if (!dir) {
        return; // 取消
    }
    try {
        localStorage.setItem(TOOL_OUTPUT_DIR_KEY, dir);
    } catch {
        /* localStorage 不可用时忽略,当次仍生效 */
    }
    void refreshToolOutputDir();
    logLocal('已设置独立工具输出目录:' + dir);
});

toolOpenDirBtn.addEventListener('click', () => {
    void window.electronAPI.openOutputDir(getToolOutputDir());
});

void refreshToolOutputDir();

// ===== 旁路监听(在用户自己的浏览器里额外开一个最小化窗口盯着某页)=====
// 与回放是两条互不相干的链路:这里只连接**用户已经打开的**浏览器,自己不启动、不关闭。
// 表单值存 localStorage —— 监听常是「每天开一次盯同一个页」,不该每次重填。
const WATCH_LS_KEY = 'macro.watchForm';
const WATCH_EVENT_LIMIT = 200; // 长跑任务,事件列表必须有界,否则开一天就把内存喂给 DOM 了

const watchPanel = byId<HTMLDivElement>('watch-panel');
const watchTitle = byId<HTMLElement>('watch-title');
const watchProvider = byId<HTMLSelectElement>('watch-provider');
const watchProfileId = byId<HTMLInputElement>('watch-profileid');
const watchEndpoint = byId<HTMLInputElement>('watch-endpoint');
const watchUrlInput = byId<HTMLInputElement>('watch-url');
const watchInterval = byId<HTMLInputElement>('watch-interval');
const watchReload = byId<HTMLInputElement>('watch-reload');
const watchExtract = byId<HTMLTextAreaElement>('watch-extract');
const watchDownload = byId<HTMLInputElement>('watch-download');
const watchRowKey = byId<HTMLInputElement>('watch-rowkey');
const watchRecycle = byId<HTMLInputElement>('watch-recycle');
const watchRecycleWrap = byId<HTMLElement>('watch-recycle-wrap');
const watchRowProfile = byId<HTMLDivElement>('watch-row-profile');
const watchRowEndpoint = byId<HTMLDivElement>('watch-row-endpoint');
const watchCopyExtractBtn = byId<HTMLButtonElement>('watch-copy-extract');
const watchStartBtn = byId<HTMLButtonElement>('watch-start');
const watchStopBtn = byId<HTMLButtonElement>('watch-stop');
const watchOpenDirBtn = byId<HTMLButtonElement>('watch-open-dir');
const watchStatusBox = byId<HTMLDivElement>('watch-status');
const watchStatusText = byId<HTMLElement>('watch-status-text');
const watchEvents = byId<HTMLDivElement>('watch-events');
const watchTaskName = byId<HTMLInputElement>('watch-task-name');
const watchTaskSaveBtn = byId<HTMLButtonElement>('watch-task-save');
const watchTaskList = byId<HTMLDivElement>('watch-tasks');
const watchStartAllBtn = byId<HTMLButtonElement>('watch-start-all');
const watchStopAllBtn = byId<HTMLButtonElement>('watch-stop-all');

watchTitle.addEventListener('click', () => {
    watchPanel.classList.toggle('collapsed');
});

/**
 * 「允许回收窗口」只在**关掉每轮刷新**时才问人。
 * 勾着每轮刷新时页面本来每轮都重新载入,回收零损失,程序自己就能定 —— 不必占用户一次判断。
 */
function syncWatchRecycleRow(): void {
    watchRecycleWrap.style.display = watchReload.checked ? 'none' : '';
}

/** 按接入方式显隐「环境编号 / 调试端点」——两者互斥,同时显示只会让人填错 */
function syncWatchProviderRows(): void {
    const manual = watchProvider.value === 'manual';
    watchRowProfile.style.display = manual ? 'none' : '';
    watchRowEndpoint.style.display = manual ? '' : 'none';
}

function saveWatchForm(): void {
    try {
        localStorage.setItem(
            WATCH_LS_KEY,
            JSON.stringify({
                provider: watchProvider.value,
                profileId: watchProfileId.value,
                endpoint: watchEndpoint.value,
                url: watchUrlInput.value,
                interval: watchInterval.value,
                reload: watchReload.checked,
                extract: watchExtract.value,
                download: watchDownload.value,
                rowKey: watchRowKey.value,
                recycle: watchRecycle.checked,
            })
        );
    } catch {
        /* 存不下就算了,不该因为记不住表单而打断功能 */
    }
}

function loadWatchForm(): void {
    try {
        const raw = localStorage.getItem(WATCH_LS_KEY);
        if (!raw) return;
        const v = JSON.parse(raw) as Record<string, unknown>;
        if (typeof v.provider === 'string') watchProvider.value = v.provider;
        if (typeof v.profileId === 'string') watchProfileId.value = v.profileId;
        if (typeof v.endpoint === 'string') watchEndpoint.value = v.endpoint;
        if (typeof v.url === 'string') watchUrlInput.value = v.url;
        if (typeof v.interval === 'string') watchInterval.value = v.interval;
        if (typeof v.reload === 'boolean') watchReload.checked = v.reload;
        if (typeof v.extract === 'string') watchExtract.value = v.extract;
        if (typeof v.download === 'string') watchDownload.value = v.download;
        if (typeof v.rowKey === 'string') watchRowKey.value = v.rowKey;
        if (typeof v.recycle === 'boolean') watchRecycle.checked = v.recycle;
    } catch {
        /* 坏数据不该让面板起不来 */
    }
}

/** 事件列表追加一行(有界:超出上限就砍掉最老的) */
function appendWatchEvent(text: string, cls: 'we-tick' | 'we-change' | 'we-error' | 'we-download'): void {
    watchEvents.querySelector('.hint')?.remove();
    const line = document.createElement('div');
    line.className = cls;
    line.textContent = text;
    watchEvents.appendChild(line);
    while (watchEvents.childElementCount > WATCH_EVENT_LIMIT) {
        watchEvents.firstElementChild?.remove();
    }
    watchEvents.scrollTop = watchEvents.scrollHeight;
}

/** 刷新状态行与按钮可用性。status 为 null = 未运行 */
function renderWatchStatus(status: WatchStatusView | null): void {
    const running = !!status?.running;
    watchStatusBox.classList.toggle('running', running);
    watchStartBtn.disabled = running;
    watchStopBtn.disabled = !running;
    if (!status) {
        watchStatusText.textContent = '未运行';
        return;
    }
    const parts = [
        running ? '运行中' : '已停止',
        status.rounds + ' 轮',
        status.changes + ' 次变化',
        '最近 ' + status.lastRowCount + ' 行',
    ];
    if (status.consecutiveErrors > 0) {
        parts.push('连续出错 ' + status.consecutiveErrors + ' 次');
    }
    if (status.consecutiveEmpty > 0) {
        parts.push('连续 ' + status.consecutiveEmpty + ' 轮没采到数据');
    }
    watchStatusText.textContent = parts.join(' · ');
}

const watchTime = (iso: string): string => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString('zh-CN', { hour12: false });
};

watchCopyExtractBtn.addEventListener('click', () => {
    const raw = extractInput.value.trim();
    if (!raw) {
        logLocal('上方「采集内容配置」还是空的,没有可复制的规则。');
        return;
    }
    watchExtract.value = raw;
    saveWatchForm();
    logLocal('已把上方采集规则复制到旁路监听。');
});

watchStartBtn.addEventListener('click', async () => {
    const url = watchUrlInput.value.trim();
    if (!url) {
        logLocal('请先填写要监听的页面地址。');
        return;
    }
    let extractCfg: unknown;
    try {
        extractCfg = JSON.parse(watchExtract.value.trim() || '{}');
    } catch (e) {
        logLocal('采集规则不是合法 JSON:' + (e as Error).message);
        return;
    }
    const fields = (extractCfg as { fields?: unknown[] }).fields;
    if (!Array.isArray(fields) || fields.length === 0) {
        logLocal('采集规则里没有任何字段(fields),监听会采不到东西。');
        return;
    }
    const downloadPattern = watchDownload.value.trim();
    if (downloadPattern === '*') {
        // `*` 会把监听页自己的 HTML/脚本/接口响应一并掐掉,页面直接白屏。
        // 主进程那边也拦(那是底线),这里拦是为了当场说清楚,而不是让用户对着白屏猜。
        logLocal('下载捕获的通配不能填 *,那会把监听页自己的响应也掐掉。请填只圈得住下载地址的写法,例如 *export*。');
        return;
    }
    const seconds = Math.max(1, Number(watchInterval.value) || 60);
    watchStartBtn.disabled = true;
    watchStatusText.textContent = '正在连接你的浏览器…';
    const res = await window.electronAPI.startWatch({
        url,
        extract: extractCfg as never,
        intervalMs: seconds * 1000,
        refresh: watchReload.checked ? 'reload' : 'none',
        // 每轮刷新的任务回收零损失,直接给 true;不刷新的任务只有本人知道页面状态能不能从网址重建,
        // 故取他勾的那一格,缺省落在「不回收」这一侧。
        allowRecycle: watchReload.checked || watchRecycle.checked,
        downloadPattern,
        rowKey: watchRowKey.value.trim(),
        external: {
            provider: watchProvider.value,
            apiBase: '', // 留空 = 自动探测 AdsPower 真实端口
            profileId: watchProfileId.value.trim(),
            apiKey: '',
            endpoint: watchEndpoint.value.trim(),
            closeOnFinish: false, // 接管型 provider 恒不关闭;写死 false 只为语义清楚
        } as never,
    });
    if (!res.ok) {
        // 报错往往是多行的「下一步该怎么做」,原样进日志比截断成一行有用
        logLocal('旁路监听启动失败:' + (res.error || '未知原因'));
        appendWatchEvent('启动失败:' + (res.error || '').split('\n')[0], 'we-error');
        renderWatchStatus(null);
        return;
    }
    saveWatchForm();
    logLocal('旁路监听已启动:' + url);
    appendWatchEvent(watchTime(new Date().toISOString()) + ' 监听已启动', 'we-change');
    renderWatchStatus(await window.electronAPI.watchStatus());
});

watchStopBtn.addEventListener('click', async () => {
    watchStopBtn.disabled = true;
    await window.electronAPI.stopWatch();
    logLocal('旁路监听已停止(只关掉了监听窗口,你原来的页面不受影响)。');
    appendWatchEvent(watchTime(new Date().toISOString()) + ' 监听已停止', 'we-tick');
    renderWatchStatus(null);
});

watchOpenDirBtn.addEventListener('click', () => {
    void window.electronAPI.openWatchDir();
    logLocal('已打开监听记录目录(watch/)。');
});

// ── 任务表:把「填一次跑一次」变成「存下来的一组任务」───────────────────
// 下面那张表单同时就是任务编辑器:填好点「存为任务」即入表,点某条的「编辑」即回填。
// 状态的单一来源是这张 map —— 列表首次拉取时用主进程给的填,之后每轮推送就地更新,
// 不为了刷个行数再去 IPC 问一遍(长跑任务 × 多条,那是每秒好几次的白费往返)。
let watchTasksCache: WatchTaskView[] = [];
const watchLiveStatus = new Map<string, WatchStatusView>();

/** 表单当前内容 → 一条任务。id 取任务名:同名 = 覆盖同一条,记录目录也一眼认得出是谁的 */
function formToTask(): WatchTaskView | null {
    const name = watchTaskName.value.trim();
    if (!name) {
        logLocal('先在上方「任务名」里给这条任务起个名字,再点「存为任务」。');
        return null;
    }
    let extract: unknown = null;
    const raw = watchExtract.value.trim();
    if (raw) {
        try {
            extract = JSON.parse(raw);
        } catch (err) {
            logLocal('采集规则不是合法 JSON,没能保存:' + (err as Error).message);
            return null;
        }
    }
    return {
        id: name,
        name,
        url: watchUrlInput.value.trim(),
        intervalSec: Math.max(1, Number(watchInterval.value) || 60),
        refresh: watchReload.checked ? 'reload' : 'none',
        allowRecycle: watchReload.checked || watchRecycle.checked,
        rowKey: watchRowKey.value.trim(),
        downloadPattern: watchDownload.value.trim(),
        extract,
        provider: watchProvider.value,
        profileId: watchProfileId.value.trim(),
        endpoint: watchEndpoint.value.trim(),
        // 改一条已存在的任务时不动它的「随全部启动」——那是列表上单独勾的,不该被一次编辑顺手改掉
        enabled: watchTasksCache.find((t) => t.id === name)?.enabled ?? true,
    };
}

/** 一条任务 → 回填表单(点「编辑」) */
function taskToForm(t: WatchTaskView): void {
    watchTaskName.value = t.name || t.id;
    watchProvider.value = t.provider;
    watchProfileId.value = t.profileId;
    watchEndpoint.value = t.endpoint;
    watchUrlInput.value = t.url;
    watchInterval.value = String(t.intervalSec);
    watchReload.checked = t.refresh === 'reload';
    watchRecycle.checked = t.allowRecycle;
    watchRowKey.value = t.rowKey;
    watchDownload.value = t.downloadPattern;
    watchExtract.value = t.extract ? JSON.stringify(t.extract, null, 2) : '';
    syncWatchProviderRows();
    syncWatchRecycleRow();
    saveWatchForm();
}

function watchRowButton(
    text: string,
    title: string,
    onClick: () => void,
    disabled = false
): HTMLButtonElement {
    const b = document.createElement('button');
    b.textContent = text;
    b.title = title;
    b.disabled = disabled;
    b.addEventListener('click', onClick);
    return b;
}

/** 画任务列表。每行自带起停 —— 多任务下「哪个在跑、跑到第几轮」必须一眼看得见 */
function renderWatchTasks(): void {
    watchTaskList.textContent = '';
    if (watchTasksCache.length === 0) {
        const hint = document.createElement('span');
        hint.className = 'hint';
        hint.textContent = '还没有保存的任务。下面填好之后点「存为任务」。';
        watchTaskList.appendChild(hint);
        return;
    }
    for (const t of watchTasksCache) {
        const st = watchLiveStatus.get(t.id) ?? null;
        const running = !!st?.running;
        const row = document.createElement('div');
        row.className = 'wt-row' + (running ? ' running' : '');

        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = t.enabled;
        chk.title = '勾上后「全部启动」会带上这条';
        chk.addEventListener('change', () => {
            void saveWatchTaskAndRefresh({ ...t, enabled: chk.checked });
        });
        row.appendChild(chk);

        const name = document.createElement('span');
        name.className = 'wt-name';
        name.textContent = t.name || t.id;
        row.appendChild(name);

        const state = document.createElement('span');
        state.className = 'wt-state';
        state.title = t.url || '(没填网址)';
        if (st) {
            const parts = [
                running ? '运行中' : '已停止',
                st.rounds + ' 轮',
                st.changes + ' 次变化',
                '最近 ' + st.lastRowCount + ' 行',
            ];
            if (st.consecutiveErrors > 0) parts.push('连续出错 ' + st.consecutiveErrors + ' 次');
            if (st.consecutiveEmpty > 0) parts.push('连续 ' + st.consecutiveEmpty + ' 轮没采到');
            state.textContent = parts.join(' · ');
        } else {
            state.textContent = t.url || '(没填网址)';
        }
        row.appendChild(state);

        row.appendChild(
            watchRowButton('✎', '把这条读回下面的表单里改', () => {
                taskToForm(t);
                logLocal('已把任务「' + (t.name || t.id) + '」读进下方表单,改完再点「存为任务」。');
            })
        );
        row.appendChild(
            watchRowButton(
                '▶',
                '只启动这一条',
                () => {
                    void (async () => {
                        const res = await window.electronAPI.startWatchTask(t.id);
                        if (!res.ok) {
                            logLocal('任务「' + t.id + '」启动失败:' + (res.error || '未知原因'));
                            appendWatchEvent(
                                '[' + t.id + '] 启动失败:' + (res.error || '').split('\n')[0],
                                'we-error'
                            );
                        } else {
                            appendWatchEvent(
                                watchTime(new Date().toISOString()) + ' [' + t.id + '] 已启动',
                                'we-change'
                            );
                        }
                        await refreshWatchTasks();
                    })();
                },
                running
            )
        );
        row.appendChild(
            watchRowButton(
                '⏹',
                '停这一条(只关它那扇窗,同一浏览器上别的任务不受影响)',
                () => {
                    void (async () => {
                        await window.electronAPI.stopWatchTask(t.id);
                        appendWatchEvent(
                            watchTime(new Date().toISOString()) + ' [' + t.id + '] 已停止',
                            'we-tick'
                        );
                        await refreshWatchTasks();
                    })();
                },
                !running
            )
        );
        row.appendChild(
            watchRowButton('🗑', '删掉这条任务(在跑的会先停掉)', () => {
                if (!confirm('确定删掉监听任务「' + (t.name || t.id) + '」吗?')) {
                    return;
                }
                void (async () => {
                    await window.electronAPI.deleteWatchTask(t.id);
                    watchLiveStatus.delete(t.id);
                    await refreshWatchTasks();
                    logLocal('已删除监听任务:' + (t.name || t.id));
                })();
            })
        );
        watchTaskList.appendChild(row);
    }
}

/** 从主进程重新拉一遍任务表与状态并重画 */
async function refreshWatchTasks(): Promise<void> {
    try {
        const info = await window.electronAPI.listWatchTasks();
        watchTasksCache = info.tasks;
        for (const s of info.statuses) {
            watchLiveStatus.set(s.id, s.status); // 主进程给的是权威值,覆盖本地缓存
        }
        renderWatchTasks();
    } catch (err) {
        logLocal('读取监听任务表失败:' + (err as Error).message);
    }
}

async function saveWatchTaskAndRefresh(t: WatchTaskView): Promise<void> {
    await window.electronAPI.saveWatchTask(t);
    await refreshWatchTasks();
}

function setupWatchPanel(): void {
    loadWatchForm();
    syncWatchProviderRows();
    syncWatchRecycleRow();
    renderWatchStatus(null);
    void refreshWatchTasks();
    watchTaskSaveBtn.addEventListener('click', () => {
        const t = formToTask();
        if (!t) {
            return;
        }
        void saveWatchTaskAndRefresh(t).then(() => logLocal('监听任务已保存:' + t.name));
    });
    watchStartAllBtn.addEventListener('click', () => {
        void (async () => {
            watchStartAllBtn.disabled = true;
            try {
                const results = await window.electronAPI.startAllWatchTasks();
                if (results.length === 0) {
                    logLocal('没有可启动的任务(要么没勾「随全部启动」,要么已经在跑了)。');
                }
                for (const r of results) {
                    appendWatchEvent(
                        watchTime(new Date().toISOString()) +
                            ' [' + r.id + '] ' +
                            (r.ok ? '已启动' : '启动失败:' + (r.error || '').split('\n')[0]),
                        r.ok ? 'we-change' : 'we-error'
                    );
                }
                await refreshWatchTasks();
            } finally {
                watchStartAllBtn.disabled = false;
            }
        })();
    });
    watchStopAllBtn.addEventListener('click', () => {
        void (async () => {
            await window.electronAPI.stopAllWatch();
            logLocal('已停止全部监听(只关掉了我们自己开的窗口,你原来的页面不受影响)。');
            renderWatchStatus(null);
            await refreshWatchTasks();
        })();
    });
    watchProvider.addEventListener('change', syncWatchProviderRows);
    watchReload.addEventListener('change', syncWatchRecycleRow);
    [
        watchProvider,
        watchProfileId,
        watchEndpoint,
        watchUrlInput,
        watchInterval,
        watchExtract,
        watchReload,
        watchRowKey,
        watchRecycle,
    ].forEach(
        (el) => el.addEventListener('change', saveWatchForm)
    );
    window.electronAPI.onWatchUpdate((info) => {
        const t = watchTime(info.at);
        // 多任务下几路事件混在同一个列表里,不标出是谁就看不出所以然;
        // 老的单任务恒为 default,不加前缀免得平白多一截噪音。
        const id = info.taskId || 'default';
        const tag = id === 'default' ? '' : '[' + id + '] ';
        if (info.status) {
            watchLiveStatus.set(id, info.status);
            renderWatchTasks(); // 就地重画,不再为刷个行数往主进程跑一趟
        }
        const n = (info.rows || []).length;
        if (info.kind === 'error') {
            appendWatchEvent(t + ' ' + tag + '出错:' + (info.message || ''), 'we-error');
        } else if (info.kind === 'download') {
            appendWatchEvent(t + ' ' + tag + '⬇ ' + (info.message || '捕获到下载'), 'we-download');
        } else if (info.kind === 'change') {
            appendWatchEvent(t + ' ' + tag + '⚡ 数据变化(' + n + ' 行)', 'we-change');
        } else if (info.empty) {
            // 静默失败就发生在这一行:采不到东西时若仍说「采集完成,无变化」,
            // 与一切正常的轮次一字不差,用户会对着失效的规则跑一整夜。
            const why = n === 0 ? '0 行' : n + ' 行,但字段全是空的';
            appendWatchEvent(t + ' ' + tag + '⚠ 什么也没采到(' + why + ')—— 若目标页确有数据,多半是采集规则没命中', 'we-error');
        } else {
            appendWatchEvent(t + ' ' + tag + '采集完成(' + n + ' 行,无变化)', 'we-tick');
        }
        // 上面那个状态行说的是「▶ 开始监听」临时跑的那一条(default);
        // 任务表里的任务各有各的状态行,不该互相顶掉。
        if (id === 'default') {
            renderWatchStatus(info.status);
        }
    });
}

// ===== 配置中心(可视化编辑运行时配置)=====
// 侧栏新板块:普通用户不必找 JSON 手改。首批仅 bank-integrate 做字段级表单,
// 其余复杂配置只给「打开文件/文件夹」入口(仍用外部编辑器改)。
const configPanel = byId<HTMLDivElement>('config-panel');
const configTitle = byId<HTMLElement>('config-title');
const configList = byId<HTMLDivElement>('config-list');
const configOpenDirBtn = byId<HTMLButtonElement>('config-open-dir');

configTitle.addEventListener('click', () => {
    configPanel.classList.toggle('collapsed');
});

configOpenDirBtn.addEventListener('click', () => {
    void window.electronAPI.openConfigDir();
    logLocal('已打开配置文件夹(config/)。');
});

// bank-integrate 5 个固定业务线的中文名(顺序 = 表单显示顺序,与后端 5 代号一致)
const BANK_MODE_LABELS: { key: string; label: string }[] = [
    { key: 'bank-integrate-domestic', label: '国内银行整合' },
    { key: 'bank-integrate-overseas', label: '海外银行整合' },
    { key: 'bank-integrate-order-match', label: '游戏订单匹配' },
    { key: 'bank-integrate-payout', label: '代付订单对账' },
    { key: 'bank-integrate-collection-payout', label: '代收代付对账' },
];

/** 加载配置中心列表:逐配置渲染一行(bank-integrate 带可视化编辑,其余仅「打开文件」) */
async function loadConfigFiles(): Promise<void> {
    try {
        const configs = await window.electronAPI.listConfigFiles();
        configList.innerHTML = '';
        if (configs.length === 0) {
            const empty = document.createElement('span');
            empty.className = 'hint';
            empty.textContent = '暂无可编辑配置。';
            configList.appendChild(empty);
            return;
        }
        for (const c of configs) {
            renderConfigRow(c);
        }
    } catch (e) {
        logLocal('加载配置列表失败:' + (e as Error).message, 'error');
    }
}

/** 渲染配置中心一行:标题 +(未生成灰标)+ 描述 + 操作按钮;bank-form 另带可折叠内联表单 */
function renderConfigRow(c: ConfigFileInfo): void {
    const row = document.createElement('div');
    row.className = 'config-row';

    const head = document.createElement('div');
    head.className = 'config-row-head';
    const label = document.createElement('span');
    label.className = 'config-row-label';
    label.textContent = c.label;
    head.appendChild(label);
    if (!c.exists) {
        const badge = document.createElement('span');
        badge.className = 'config-row-badge';
        badge.textContent = '未生成';
        badge.title = '该配置文件尚未生成,首次使用对应功能或点「打开文件」时会自动创建。';
        head.appendChild(badge);
    }

    const actions = document.createElement('div');
    actions.className = 'config-row-actions';

    // 表单容器(仅 bank-form 用,惰性渲染:首次点「可视化编辑」才拉数据构建)
    const formHost = document.createElement('div');
    formHost.className = 'cfg-form';
    formHost.style.display = 'none';

    if (c.editor === 'bank-form') {
        const editBtn = document.createElement('button');
        editBtn.className = 'plugin-run-now';
        editBtn.textContent = '✏️ 可视化编辑';
        let built = false;
        editBtn.addEventListener('click', () => {
            const showing = formHost.style.display !== 'none';
            if (showing) {
                formHost.style.display = 'none';
                editBtn.textContent = '✏️ 可视化编辑';
                return;
            }
            formHost.style.display = '';
            editBtn.textContent = '收起编辑';
            if (!built) {
                built = true;
                void renderBankForm(formHost);
            }
        });
        actions.appendChild(editBtn);
    }

    const openBtn = document.createElement('button');
    openBtn.className = 'cfg-btn';
    openBtn.textContent = '📄 打开文件';
    openBtn.title = '在系统文件管理器中定位该 JSON(未生成则打开配置目录)';
    openBtn.addEventListener('click', () => {
        void window.electronAPI.revealConfigFile(c.name);
        logLocal('已打开配置文件:' + c.label);
    });
    actions.appendChild(openBtn);

    head.appendChild(actions);
    row.appendChild(head);

    const desc = document.createElement('div');
    desc.className = 'config-desc';
    desc.textContent = c.description;
    row.appendChild(desc);

    row.appendChild(formHost);
    configList.appendChild(row);
}

/** 构建 bank-integrate 可视化表单到指定容器(读当前配置预填;保存后刷新独立工具面板文案) */
async function renderBankForm(host: HTMLElement): Promise<void> {
    host.innerHTML = '<span class="hint">正在加载配置…</span>';
    let cfg: BankIntegrateConfig;
    try {
        cfg = await window.electronAPI.readBankIntegrateConfig();
    } catch (e) {
        host.innerHTML = '';
        const err = document.createElement('span');
        err.className = 'hint';
        err.textContent = '读取配置失败:' + (e as Error).message;
        host.appendChild(err);
        return;
    }
    host.innerHTML = '';

    // 顶部:单次整合超时(毫秒)
    const timeoutField = document.createElement('div');
    timeoutField.className = 'cfg-field';
    const timeoutLabel = document.createElement('span');
    timeoutLabel.className = 'cfg-field-label';
    timeoutLabel.textContent = '单次整合超时(毫秒,缺省 300000)';
    const timeoutInput = document.createElement('input');
    timeoutInput.className = 'cfg-input';
    timeoutInput.type = 'number';
    timeoutInput.min = '1';
    timeoutInput.value = String(cfg.timeoutMs ?? 300000);
    timeoutField.append(timeoutLabel, timeoutInput);
    host.appendChild(timeoutField);

    // 5 个固定 mode 块;每块收集器返回该 mode 的最新对象
    const collectors: (() => { key: string; mode: BankIntegrateMode })[] = [];
    for (const { key, label } of BANK_MODE_LABELS) {
        const m = cfg.modes[key] ?? { executable: '' };
        const block = document.createElement('div');
        block.className = 'cfg-mode';

        const title = document.createElement('div');
        title.className = 'cfg-mode-title';
        title.textContent = label;
        block.appendChild(title);

        // 可执行文件路径 + 选择按钮
        const pathField = document.createElement('div');
        pathField.className = 'cfg-field';
        const pathLabel = document.createElement('span');
        pathLabel.className = 'cfg-field-label';
        pathLabel.textContent = '可执行文件路径';
        const pathRow = document.createElement('div');
        pathRow.className = 'cfg-path-row';
        const pathInput = document.createElement('input');
        pathInput.className = 'cfg-input';
        pathInput.value = m.executable ?? '';
        pathInput.placeholder = '留空则用内置默认路径';
        const pickBtn = document.createElement('button');
        pickBtn.className = 'cfg-btn';
        pickBtn.textContent = '选择文件';
        pickBtn.addEventListener('click', () => {
            void window.electronAPI.chooseExecutableFile().then((p) => {
                if (p) {
                    pathInput.value = p;
                }
            });
        });
        pathRow.append(pathInput, pickBtn);
        pathField.append(pathLabel, pathRow);
        block.appendChild(pathField);

        // 面板描述(留空回退内置说明)
        const descField = document.createElement('div');
        descField.className = 'cfg-field';
        const descLabel = document.createElement('span');
        descLabel.className = 'cfg-field-label';
        descLabel.textContent = '面板描述(留空用内置说明)';
        const descArea = document.createElement('textarea');
        descArea.className = 'cfg-textarea';
        descArea.value = m.description ?? '';
        descArea.placeholder = '留空则用内置说明';
        descField.append(descLabel, descArea);
        block.appendChild(descField);

        // 示例文件名(可增删,留空回退内置示例)
        const exField = document.createElement('div');
        exField.className = 'cfg-field';
        const exLabel = document.createElement('span');
        exLabel.className = 'cfg-field-label';
        exLabel.textContent = '示例文件名(留空用内置示例)';
        const exList = document.createElement('div');
        exList.className = 'cfg-field';
        const addExRow = (val: string): void => {
            const exRow = document.createElement('div');
            exRow.className = 'cfg-ex-row';
            const exInput = document.createElement('input');
            exInput.className = 'cfg-input';
            exInput.value = val;
            const del = document.createElement('button');
            del.className = 'cfg-del';
            del.textContent = '✖';
            del.title = '删除该示例';
            del.addEventListener('click', () => exRow.remove());
            exRow.append(exInput, del);
            exList.appendChild(exRow);
        };
        for (const ex of m.examples ?? []) {
            addExRow(ex);
        }
        const addExBtn = document.createElement('button');
        addExBtn.className = 'cfg-btn';
        addExBtn.textContent = '➕ 添加示例';
        addExBtn.addEventListener('click', () => addExRow(''));
        exField.append(exLabel, exList, addExBtn);
        block.appendChild(exField);

        host.appendChild(block);

        collectors.push(() => {
            const mode: BankIntegrateMode = { executable: pathInput.value.trim() };
            const d = descArea.value.trim();
            if (d) {
                mode.description = d;
            }
            const exs = Array.from(exList.querySelectorAll<HTMLInputElement>('input'))
                .map((el) => el.value.trim())
                .filter((v) => v.length > 0);
            if (exs.length) {
                mode.examples = exs;
            }
            return { key, mode };
        });
    }

    // 保存:采集 → 空描述/空示例省略(回退内置)→ 写盘 → 刷新独立工具面板文案
    const saveBtn = document.createElement('button');
    saveBtn.className = 'cfg-save';
    saveBtn.textContent = '💾 保存';
    saveBtn.addEventListener('click', () => {
        const modes: Record<string, BankIntegrateMode> = {};
        for (const collect of collectors) {
            const { key, mode } = collect();
            modes[key] = mode;
        }
        const t = Number(timeoutInput.value);
        const out: BankIntegrateConfig = {
            timeoutMs: Number.isFinite(t) && t > 0 ? t : 300000,
            modes,
        };
        void window.electronAPI.saveBankIntegrateConfig(out).then((r) => {
            if (r.ok) {
                logLocal('已保存 银行整合 配置。独立工具面板文案已刷新。');
                void loadPlugins(); // 让「独立工具」面板 description/examples 即时反映改动
            } else {
                logLocal('保存 银行整合 配置失败:' + (r.error ?? '未知错误'), 'error');
            }
        });
    });
    host.appendChild(saveBtn);
}

/**
 * 渲染一行插件到指定容器(行 + 其后兄弟描述节点)。
 * @param withCheckbox 为真=附加处理板块(复选框 + 直接运行);为假=独立工具板块(只有「运行」按钮)
 */
function renderPluginRow(
    container: HTMLElement,
    p: PostProcessorManifest,
    withCheckbox: boolean
): void {
    const row = document.createElement('div');
    row.className = 'plugin-row';
    let checkbox: HTMLInputElement | null = null;
    if (withCheckbox) {
        // 附加处理:左侧勾选(随「运行」执行)+ 名称,右侧「直接运行」按钮
        const label = document.createElement('label');
        label.className = 'plugin-item';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.dataset.pluginType = p.type;
        checkbox = cb;
        // 勾选变化:联动该插件选项输入的可用性,并随宏自动保存(与提取规则等其它改动一致)
        cb.addEventListener('change', () => {
            syncPluginOptionEnabled(p.type);
            scheduleAutosave();
        });
        const name = document.createElement('span');
        name.textContent = p.label;
        label.appendChild(cb);
        label.appendChild(name);
        row.appendChild(label);
    } else {
        // 独立工具:仅名称(无复选框),名称占满把按钮推到右侧
        const name = document.createElement('span');
        name.className = 'plugin-item';
        name.textContent = p.label;
        row.appendChild(name);
    }
    if (p.directRun === false) {
        // 输入来自回放本身(如采集数据行),没有「选文件直接处理」这回事 → 不给按钮,改标一句说明来源
        const only = document.createElement('span');
        only.className = 'plugin-auto-note';
        only.textContent = '随「运行宏」自动执行';
        only.title = '本插件处理的是回放采集到的数据,不能脱离宏单独选文件运行';
        row.appendChild(only);
    } else {
        const runNow = document.createElement('button');
        runNow.className = 'plugin-run-now';
        runNow.textContent = withCheckbox ? '直接运行' : '运行';
        runNow.title = withCheckbox
            ? '不跑宏,直接选文件处理'
            : '选文件直接运行,产出整合/对账结果(与录制的宏无关)';
        // 独立工具行(withCheckbox=false)透传板块共用的输出目录(点击时读 localStorage,选目录后无需重渲染即生效);
        // 附加处理行传 undefined,产物仍落默认 exports。
        runNow.addEventListener('click', () =>
            void runPluginDirect(p.type, p.label, withCheckbox ? undefined : getToolOutputDir())
        );
        row.appendChild(runNow);
    }
    const desc = document.createElement('div');
    desc.className = 'plugin-desc';
    desc.textContent = p.description;
    container.appendChild(row);
    container.appendChild(desc);
    // 可配选项:仅附加处理板块渲染(独立工具不随宏保存,没有 options 的归宿)。
    // 值随宏存进 postProcess[].options,未勾选该插件时输入禁用(避免填了却不生效的错觉)。
    if (withCheckbox && p.optionFields?.length) {
        const box = document.createElement('div');
        box.className = 'plugin-options';
        for (const f of p.optionFields) {
            const line = document.createElement('div');
            line.className = 'plugin-option-line';
            const lab = document.createElement('span');
            lab.className = 'plugin-option-label';
            lab.textContent = f.label;
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'plugin-option-input';
            input.dataset.pluginType = p.type;
            input.dataset.optionKey = f.key;
            input.placeholder = f.placeholder ?? '';
            input.disabled = !checkbox?.checked;
            input.addEventListener('input', () => scheduleAutosave());
            line.appendChild(lab);
            line.appendChild(input);
            box.appendChild(line);
            if (f.hint) {
                const hint = document.createElement('div');
                hint.className = 'plugin-option-hint';
                hint.textContent = f.hint;
                box.appendChild(hint);
            }
        }
        container.appendChild(box);
    }
    // 示例文件名:每个渲染成可点复制的 chip(点击复制文件名 → 按钮短暂显示「✓ 已复制」)
    if (p.examples?.length) {
        const box = document.createElement('div');
        box.className = 'plugin-examples';
        const hint = document.createElement('span');
        hint.className = 'ex-hint';
        hint.textContent = '示例(点复制):';
        box.appendChild(hint);
        for (const name of p.examples) {
            const chip = document.createElement('button');
            chip.className = 'plugin-example';
            chip.title = '复制文件名:' + name;
            chip.textContent = '📋 ' + name;
            chip.addEventListener('click', () => {
                void copyToClipboard(name).then((ok) => {
                    if (ok) {
                        const orig = chip.textContent;
                        chip.textContent = '✓ 已复制';
                        chip.classList.add('copied');
                        setTimeout(() => {
                            chip.textContent = orig;
                            chip.classList.remove('copied');
                        }, 1200);
                        logLocal('已复制文件名:' + name);
                    } else {
                        logLocal('复制失败,请手动选中文件名复制:' + name, 'error');
                    }
                });
            });
            box.appendChild(chip);
        }
        container.appendChild(box);
    }
}

/** 从后端注册表拉取可用插件,按 standalone 分流渲染到「附加处理」与「独立工具」两个板块 */
async function loadPlugins(): Promise<void> {
    try {
        const plugins = await window.electronAPI.listPlugins();
        pluginList.innerHTML = '';
        toolList.innerHTML = '';
        const processors = plugins.filter((p) => !p.standalone);
        const tools = plugins.filter((p) => p.standalone);
        if (processors.length === 0) {
            const empty = document.createElement('span');
            empty.className = 'hint';
            empty.textContent = '暂无可用插件。';
            pluginList.appendChild(empty);
        } else {
            for (const p of processors) {
                renderPluginRow(pluginList, p, true);
            }
        }
        if (tools.length === 0) {
            const empty = document.createElement('span');
            empty.className = 'hint';
            empty.textContent = '暂无可用工具。';
            toolList.appendChild(empty);
        } else {
            for (const p of tools) {
                renderPluginRow(toolList, p, false);
            }
        }
    } catch (e) {
        logLocal('加载插件列表失败:' + (e as Error).message, 'error');
    }
}

/** 直接运行某插件/工具:弹文件选择(主进程),对所选文件直接处理,不跑宏;outputDir=独立工具指定的输出目录 */
async function runPluginDirect(type: string, label: string, outputDir?: string): Promise<void> {
    setBusy(true);
    logLocal(`直接运行「${label}」:请选择要处理的文件(可多选 zip/csv/xls/xlsx/pdf)……`);
    try {
        const res = await window.electronAPI.runPlugin(type, outputDir);
        if (res.canceled) {
            logLocal('已取消直接运行。');
        } else {
            for (const r of res.results ?? []) {
                logLocal(`后处理「${r.type}」:${r.message}`);
            }
        }
    } catch (e) {
        logLocal('直接运行插件异常:' + (e as Error).message, 'error');
    } finally {
        setBusy(false);
    }
}

/** 当前勾选启用的插件 type 列表 */
function selectedPluginTypes(): string[] {
    const boxes = pluginList.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-plugin-type]');
    const picked: string[] = [];
    boxes.forEach((cb) => {
        const type = cb.dataset.pluginType;
        if (cb.checked && type) {
            picked.push(type);
        }
    });
    return picked;
}

/** 取某插件的全部选项输入框 */
function pluginOptionInputs(type: string): NodeListOf<HTMLInputElement> {
    return pluginList.querySelectorAll<HTMLInputElement>(
        `input.plugin-option-input[data-plugin-type="${type}"]`
    );
}

/** 未勾选该插件时禁用其选项输入,避免「填了却不生效」的错觉 */
function syncPluginOptionEnabled(type: string): void {
    const cb = pluginList.querySelector<HTMLInputElement>(
        `input[type="checkbox"][data-plugin-type="${type}"]`
    );
    pluginOptionInputs(type).forEach((input) => {
        input.disabled = !cb?.checked;
    });
}

/**
 * 组装写入宏的 postProcess:勾选的插件 + 其非空选项值。
 * 选项全空则不写 options 键,保持宏 JSON 干净、且与旧宏(只有 type)完全同形。
 */
function selectedPluginSpecs(): NonNullable<Macro['postProcess']> {
    return selectedPluginTypes().map((type) => {
        const options: Record<string, unknown> = {};
        pluginOptionInputs(type).forEach((input) => {
            const key = input.dataset.optionKey;
            const value = input.value.trim();
            if (key && value) {
                options[key] = value;
            }
        });
        return Object.keys(options).length > 0 ? { type, options } : { type };
    });
}

/** 依据宏的 postProcess 回显勾选与选项值(宏里有但当前未注册的 type 忽略) */
function refreshPluginSelection(postProcess: Macro['postProcess']): void {
    const specs = Array.isArray(postProcess) ? postProcess : [];
    const byType = new Map<string, Record<string, unknown>>();
    for (const s of specs) {
        if (s?.type) {
            byType.set(s.type, (s.options ?? {}) as Record<string, unknown>);
        }
    }
    const boxes = pluginList.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-plugin-type]');
    boxes.forEach((cb) => {
        const type = cb.dataset.pluginType;
        cb.checked = !!type && byType.has(type);
        if (!type) {
            return;
        }
        const options = byType.get(type) ?? {};
        pluginOptionInputs(type).forEach((input) => {
            const key = input.dataset.optionKey;
            const v = key ? options[key] : undefined;
            input.value = typeof v === 'string' ? v : ''; // 宏里没有 → 清空,防上个宏残留
        });
        syncPluginOptionEnabled(type);
    });
}

// ===== 宏库:批量列出 macros/ 目录、逐个/批量运行、一键载入 =====
const macroLibPanel = byId<HTMLDivElement>('macro-lib-panel');
const macroLibTitle = byId<HTMLElement>('macro-lib-title');
const macroLibList = byId<HTMLDivElement>('macro-lib-list');
const macroLibRefreshBtn = byId<HTMLButtonElement>('macro-lib-refresh');
const macroLibRunSelectedBtn = byId<HTMLButtonElement>('macro-lib-run-selected');
const macroLibOpenDirBtn = byId<HTMLButtonElement>('macro-lib-open-dir');

macroLibTitle.addEventListener('click', () => {
    macroLibPanel.classList.toggle('collapsed');
});

/** 扫描 macros/ 目录并渲染宏库列表(每项:勾选 + 名称/步数 + 打开 + 运行) */
async function renderMacroLibrary(): Promise<void> {
    let macros: MacroSummary[];
    try {
        macros = await window.electronAPI.listMacros();
    } catch (e) {
        logLocal('扫描宏库失败:' + (e as Error).message, 'error');
        return;
    }
    macroLibList.innerHTML = '';
    if (macros.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'hint';
        empty.textContent = '宏库为空。录制并「保存宏」后,会出现在这里。';
        macroLibList.appendChild(empty);
        return;
    }
    for (const m of macros) {
        const row = document.createElement('div');
        row.className = 'macro-item';

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.dataset.filePath = m.filePath;
        cb.title = '勾选后可用「运行选中」批量顺序运行';

        const info = document.createElement('div');
        info.className = 'macro-item-info';
        const name = document.createElement('span');
        name.className = 'macro-item-name';
        name.textContent = m.name;
        name.title = m.filePath;
        const meta = document.createElement('span');
        meta.className = 'macro-item-meta';
        meta.textContent = `${m.stepCount} 步`;
        info.appendChild(name);
        info.appendChild(meta);

        const openBtn = document.createElement('button');
        openBtn.className = 'macro-item-open';
        openBtn.textContent = '打开';
        openBtn.title = '载入到左侧编辑区(可查看/修改步骤)';
        openBtn.addEventListener('click', () => void openMacroFromLibrary(m.filePath));

        const runBtn2 = document.createElement('button');
        runBtn2.className = 'macro-item-run';
        runBtn2.textContent = '运行';
        runBtn2.title = '后台直接运行此宏(不改动当前编辑区)';
        runBtn2.addEventListener('click', () => void runMacroFromLibrary(m));

        row.appendChild(cb);
        row.appendChild(info);
        row.appendChild(openBtn);
        row.appendChild(runBtn2);
        macroLibList.appendChild(row);
    }
    // 忙态下同步禁用列表内按钮(与主运行按钮一致)
    setMacroLibButtonsDisabled(runBtn.disabled || startBtn.disabled);
}

/** 统一切换宏库面板内所有按钮的禁用态(运行/录制忙时禁用,避免叠跑) */
function setMacroLibButtonsDisabled(disabled: boolean): void {
    macroLibRefreshBtn.disabled = disabled;
    macroLibRunSelectedBtn.disabled = disabled;
    macroLibList.querySelectorAll('button').forEach((b) => {
        (b as HTMLButtonElement).disabled = disabled;
    });
}

/** 宏库「打开」:按路径读取并载入编辑区(复用 applyLoadedMacro) */
async function openMacroFromLibrary(filePath: string): Promise<void> {
    let loaded: { macro: Macro; captures: MacroCaptures | null; filePath: string } | null = null;
    try {
        loaded = await window.electronAPI.readMacro(filePath);
    } catch (e) {
        logLocal('打开宏失败:' + (e as Error).message, 'error');
        return;
    }
    if (!loaded) {
        logLocal('打开宏失败:文件可能已被移动或损坏。请点🔄刷新。', 'error');
        return;
    }
    applyLoadedMacro(loaded);
}

/** 宏库「运行」:后台直接运行该宏,不改动编辑区(结果不回填编辑区步骤) */
async function runMacroFromLibrary(summary: MacroSummary): Promise<void> {
    let loaded: { macro: Macro; captures: MacroCaptures | null; filePath: string } | null = null;
    try {
        loaded = await window.electronAPI.readMacro(summary.filePath);
    } catch (e) {
        logLocal('读取宏失败:' + (e as Error).message, 'error');
        return;
    }
    if (!loaded) {
        logLocal('读取宏失败:文件可能已被移动或损坏。请点🔄刷新。', 'error');
        return;
    }
    if (!Array.isArray(loaded.macro.steps) || loaded.macro.steps.length === 0) {
        logLocal(`宏「${summary.name}」没有任何步骤,已跳过。`, 'error');
        return;
    }
    setBusy(true);
    setMacroLibButtonsDisabled(true);
    logLocal(`后台运行宏「${summary.name}」……(将弹出 Playwright 浏览器窗口,当前编辑区不受影响)`);
    try {
        const result = await invokeRunMacro(loaded.macro, loaded.filePath);
        reportRunResult(result, { fromEditor: false });
    } catch (e) {
        logLocal('运行宏异常:' + (e as Error).message, 'error');
    } finally {
        setBusy(false);
        setMacroLibButtonsDisabled(false);
        activeRunId = null;
        hidePauseModal();
    }
}

/** 宏库「运行选中」:按勾选顺序依次运行选中的多个宏,逐个汇报 + 末尾汇总 */
async function runSelectedMacros(): Promise<void> {
    const boxes = macroLibList.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-file-path]');
    const picked: string[] = [];
    boxes.forEach((cb) => {
        if (cb.checked && cb.dataset.filePath) {
            picked.push(cb.dataset.filePath);
        }
    });
    if (picked.length === 0) {
        logLocal('请先勾选要批量运行的宏。', 'error');
        return;
    }
    setBusy(true);
    setMacroLibButtonsDisabled(true);
    logLocal(`开始批量运行 ${picked.length} 个宏(依次顺序执行)……`);
    let okCount = 0;
    let failCount = 0;
    try {
        for (let k = 0; k < picked.length; k += 1) {
            const filePath = picked[k];
            let loaded: { macro: Macro; captures: MacroCaptures | null; filePath: string } | null = null;
            try {
                loaded = await window.electronAPI.readMacro(filePath);
            } catch (e) {
                loaded = null;
                logLocal(`[${k + 1}/${picked.length}] 读取失败:${(e as Error).message}`, 'error');
            }
            if (!loaded || !Array.isArray(loaded.macro.steps) || loaded.macro.steps.length === 0) {
                if (loaded) {
                    logLocal(`[${k + 1}/${picked.length}] 宏「${loaded.macro.name}」无步骤,已跳过。`, 'error');
                }
                failCount += 1;
                continue;
            }
            const label = loaded.macro.name || filePath;
            logLocal(`[${k + 1}/${picked.length}] 运行「${label}」……`);
            try {
                const result = await invokeRunMacro(loaded.macro, filePath);
                reportRunResult(result, { fromEditor: false });
                if (result.ok && result.verdict !== 'fail') {
                    okCount += 1;
                } else if (!result.cancelled) {
                    failCount += 1;
                }
                if (result.cancelled) {
                    logLocal('批量运行已被用户停止,后续宏不再执行。');
                    break;
                }
            } catch (e) {
                failCount += 1;
                logLocal(`[${k + 1}/${picked.length}] 运行异常:${(e as Error).message}`, 'error');
            }
            activeRunId = null;
        }
        logLocal(`批量运行结束:成功 ${okCount} 个,失败/跳过 ${failCount} 个。`);
    } finally {
        setBusy(false);
        setMacroLibButtonsDisabled(false);
        activeRunId = null;
        hidePauseModal();
    }
}

macroLibRefreshBtn.addEventListener('click', () => void renderMacroLibrary());
macroLibRunSelectedBtn.addEventListener('click', () => void runSelectedMacros());
macroLibOpenDirBtn.addEventListener('click', () => {
    void window.electronAPI.openMacrosDir();
});

// ===== 浏览器登录态(回放复用)=====
const browserPanel = byId<HTMLDivElement>('browser-panel');
const browserTitle = byId<HTMLElement>('browser-title');
const bcChrome = byId<HTMLInputElement>('bc-chrome');
const bcPersist = byId<HTMLInputElement>('bc-persist');
const bcInject = byId<HTMLInputElement>('bc-inject');
const bcLocalStorage = byId<HTMLInputElement>('bc-localstorage');
const bcDir = byId<HTMLSpanElement>('bc-dir');
const bcChooseBtn = byId<HTMLButtonElement>('bc-choose');
const bcDirRow = bcChooseBtn.parentElement as HTMLDivElement;
// 回放浏览器来源(内置 / 外部指纹浏览器)
const bcModeBuiltin = byId<HTMLInputElement>('bc-mode-builtin');
const bcModeExternal = byId<HTMLInputElement>('bc-mode-external');
const bcExternalBox = byId<HTMLDivElement>('bc-external-box');
const bcBuiltinBox = byId<HTMLDivElement>('bc-builtin-box');
const bcProvider = byId<HTMLSelectElement>('bc-provider');
const bcApiBase = byId<HTMLInputElement>('bc-apibase');
const bcProfileId = byId<HTMLInputElement>('bc-profileid');
const bcApiKey = byId<HTMLInputElement>('bc-apikey');
const bcEndpoint = byId<HTMLInputElement>('bc-endpoint');
const bcCloseFinish = byId<HTMLInputElement>('bc-close-finish');
const bcTestBtn = byId<HTMLButtonElement>('bc-test');
const bcTestResult = byId<HTMLSpanElement>('bc-test-result');

browserTitle.addEventListener('click', () => {
    browserPanel.classList.toggle('collapsed');
});

/** 各接入方式各自需要哪些字段行(其余整行隐藏,免让用户面对无关输入框) */
const BC_PROVIDER_FIELDS: Record<string, string[]> = {
    adspower: ['bc-row-apibase', 'bc-row-profile', 'bc-row-apikey'],
    manual: ['bc-row-endpoint'],
};

/** 按当前接入方式显示/隐藏参数行 */
function applyProviderFields(provider: string): void {
    const want = BC_PROVIDER_FIELDS[provider] ?? ['bc-row-endpoint'];
    for (const id of ['bc-row-apibase', 'bc-row-profile', 'bc-row-apikey', 'bc-row-endpoint']) {
        document.getElementById(id)?.classList.toggle('hidden', !want.includes(id));
    }
    // 手动填端点方式下浏览器不是本程序启的,收尾恒不关闭,故该开关无意义
    bcCloseFinish.disabled = provider === 'manual';
}

/** 把配置回填到全部控件,并依「来源」与「持久化」两个开关联动可用性 */
function applyBrowserConfig(cfg: BrowserConfig): void {
    const isExternal = cfg.launchMode === 'external';
    bcModeBuiltin.checked = !isExternal;
    bcModeExternal.checked = isExternal;
    bcExternalBox.classList.toggle('on', isExternal);
    // 选了外部浏览器时,内置专属的四个开关整体置灰:外部环境自带指纹与登录态,
    // 再叠加本机内核偏好 / 持久化目录 / cookie 注入只会污染它(主进程侧也会跳过,这里是视觉对齐)
    bcBuiltinBox.classList.toggle('disabled', isExternal);
    bcProvider.value = cfg.external.provider;
    applyProviderFields(cfg.external.provider);
    bcApiBase.value = cfg.external.apiBase;
    bcProfileId.value = cfg.external.profileId;
    bcApiKey.value = cfg.external.apiKey;
    bcEndpoint.value = cfg.external.endpoint;
    bcCloseFinish.checked = cfg.external.closeOnFinish;
    bcChrome.checked = cfg.useSystemChrome;
    bcPersist.checked = cfg.persistProfile;
    bcInject.checked = cfg.injectRecordingSession;
    bcLocalStorage.checked = cfg.injectRecordingLocalStorage;
    bcDir.textContent = cfg.userDataDir;
    bcDir.title = cfg.userDataDir;
    // 未开启持久化时,目录显示与选择按钮置灰
    bcDirRow.classList.toggle('disabled', !cfg.persistProfile);
}

/** 提交 external 段的局部改动(合并当前控件值,避免只传一个字段把其余覆盖成空) */
async function saveExternal(patch: Partial<ExternalBrowserConfig>): Promise<void> {
    const current: ExternalBrowserConfig = {
        provider: bcProvider.value,
        endpoint: bcEndpoint.value,
        apiBase: bcApiBase.value,
        profileId: bcProfileId.value,
        apiKey: bcApiKey.value,
        closeOnFinish: bcCloseFinish.checked,
    };
    const cfg = await window.electronAPI.setBrowserConfig({ external: { ...current, ...patch } });
    applyBrowserConfig(cfg);
}

/** 加载并回填浏览器登录态配置 */
async function loadBrowserConfig(): Promise<void> {
    try {
        const cfg = await window.electronAPI.getBrowserConfig();
        applyBrowserConfig(cfg);
    } catch (e) {
        logLocal('加载浏览器登录态配置失败:' + (e as Error).message, 'error');
    }
}

bcChrome.addEventListener('change', async () => {
    const cfg = await window.electronAPI.setBrowserConfig({ useSystemChrome: bcChrome.checked });
    applyBrowserConfig(cfg);
});

bcPersist.addEventListener('change', async () => {
    const cfg = await window.electronAPI.setBrowserConfig({ persistProfile: bcPersist.checked });
    applyBrowserConfig(cfg);
});

bcInject.addEventListener('change', async () => {
    const cfg = await window.electronAPI.setBrowserConfig({
        injectRecordingSession: bcInject.checked,
    });
    applyBrowserConfig(cfg);
});

bcLocalStorage.addEventListener('change', async () => {
    const cfg = await window.electronAPI.setBrowserConfig({
        injectRecordingLocalStorage: bcLocalStorage.checked,
    });
    applyBrowserConfig(cfg);
});

bcChooseBtn.addEventListener('click', async () => {
    const dir = await window.electronAPI.chooseUserDataDir();
    if (!dir) {
        return; // 取消
    }
    const cfg = await window.electronAPI.setBrowserConfig({ userDataDir: dir });
    applyBrowserConfig(cfg);
    logLocal('已设置浏览器 profile 目录:' + dir);
});

// ===== 回放浏览器来源(内置 / 外部指纹浏览器)=====
/** 用接入方式列表填充下拉(由主进程从注册表读,新增一家浏览器无需改前端) */
async function loadBrowserProviders(): Promise<void> {
    try {
        const list = await window.electronAPI.listBrowserProviders();
        bcProvider.innerHTML = '';
        for (const p of list) {
            const opt = document.createElement('option');
            opt.value = p.name;
            opt.textContent = p.label;
            bcProvider.appendChild(opt);
        }
    } catch (e) {
        logLocal('加载外部浏览器接入方式失败:' + (e as Error).message, 'error');
    }
}

/** 切换回放浏览器来源(下次回放生效) */
async function setLaunchMode(mode: 'builtin' | 'external'): Promise<void> {
    const cfg = await window.electronAPI.setBrowserConfig({ launchMode: mode });
    applyBrowserConfig(cfg);
    bcTestResult.textContent = '';
    bcTestResult.className = 'hint';
    logLocal(mode === 'external' ? '回放将接管外部浏览器(下次回放生效)。' : '回放将使用内置浏览器。');
}

bcModeBuiltin.addEventListener('change', () => {
    if (bcModeBuiltin.checked) {
        void setLaunchMode('builtin');
    }
});

bcModeExternal.addEventListener('change', () => {
    if (bcModeExternal.checked) {
        void setLaunchMode('external');
    }
});

bcProvider.addEventListener('change', () => {
    void saveExternal({ provider: bcProvider.value });
});

// 文本框用 change(失焦/回车)而非 input:避免每敲一个字符写一次盘
bcApiBase.addEventListener('change', () => {
    void saveExternal({ apiBase: bcApiBase.value });
});

bcProfileId.addEventListener('change', () => {
    void saveExternal({ profileId: bcProfileId.value });
});

bcApiKey.addEventListener('change', () => {
    void saveExternal({ apiKey: bcApiKey.value });
});

bcEndpoint.addEventListener('change', () => {
    void saveExternal({ endpoint: bcEndpoint.value });
});

bcCloseFinish.addEventListener('change', () => {
    void saveExternal({ closeOnFinish: bcCloseFinish.checked });
});

bcTestBtn.addEventListener('click', async () => {
    // 先落盘当前输入(用户可能改完没失焦就点测试),再让主进程按已存配置去连
    await saveExternal({});
    bcTestBtn.disabled = true;
    bcTestResult.className = 'hint';
    bcTestResult.textContent = '正在连接…';
    try {
        const r = await window.electronAPI.testExternalBrowser();
        bcTestResult.className = r.ok ? 'hint ok' : 'hint err';
        bcTestResult.textContent = r.ok ? '连接成功:' + r.detail : '连接失败:' + r.error;
        bcTestResult.title = r.ok ? r.detail ?? '' : r.error ?? '';
        logLocal(r.ok ? '外部浏览器连接成功:' + r.detail : '外部浏览器连接失败:' + r.error, r.ok ? 'info' : 'error');
    } catch (e) {
        bcTestResult.className = 'hint err';
        bcTestResult.textContent = '连接失败:' + (e as Error).message;
    } finally {
        bcTestBtn.disabled = false;
    }
});

// ===== AI 提取 =====
/** 加载配置档并填充下拉 */
async function loadAiProfiles(): Promise<void> {
    try {
        const info = await window.electronAPI.aiListProfiles();
        aiProfileSel.innerHTML = '';
        for (const p of info.profiles) {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = p.model ? `${p.label}(${p.model})` : p.label;
            if (p.id === info.defaultProfile) {
                opt.selected = true;
            }
            aiProfileSel.appendChild(opt);
        }
        if (info.profiles.length === 0) {
            logLocal('未找到 AI 配置档,请检查 ai-config.json。', 'error');
        }
    } catch (e) {
        logLocal('加载 AI 配置档失败:' + (e as Error).message, 'error');
    }
}

/** 取当前 webview 页面的完整 HTML */
async function getPageHtml(): Promise<string> {
    const result = await webview.executeJavaScript('document.documentElement.outerHTML');
    return typeof result === 'string' ? result : '';
}

function setAiBusy(busy: boolean): void {
    aiGenerateBtn.disabled = busy;
    aiGenerateBtn.textContent = busy ? 'AI 生成中…' : 'AI 生成规则';
    // 忙态时状态区显示旋转加载圆环
    aiStatusEl.classList.toggle('ai-loading', busy);
}

/**
 * list-action 动作归一化形态(渲染进程侧,纯数据)。
 * filter/onFilterFail/waitFor 为动作级 gate;isFinally 为收尾标记(总会在末尾执行)。
 */
interface NormalizedAction {
    selector: string;
    scope: 'item' | 'page';
    /** 动作级前置筛选(gate);null/缺省=无 */
    filter?: FilterState | null;
    /** gate 不满足时处置,缺省 abort */
    onFilterFail?: 'skip' | 'abort';
    /** 求值/点击前先等此选择器可见 */
    waitFor?: string;
    /** 是否为收尾动作(总会在末尾执行、忽略自身 gate) */
    isFinally?: boolean;
}

/**
 * 把 actionSelector(字符串 / 字符串或对象数组)归一化为动作数组。
 * 空串→空数组(点列表项本身);字符串→项内动作;对象补默认 scope + 动作级 gate/收尾标记;过滤空 selector。
 * 与 core/extractor.ts 的 normalizeActions 同语义(此处为渲染进程免依赖 playwright 的轻量副本)。
 */
function normalizeActionSelector(
    actionSelector:
        | string
        | Array<
              | string
              | { selector?: string; scope?: string; filter?: unknown; onFilterFail?: string; waitFor?: string; finally?: boolean }
          >
        | undefined
): NormalizedAction[] {
    const raw = Array.isArray(actionSelector) ? actionSelector : [actionSelector];
    const actions: NormalizedAction[] = [];
    for (const entry of raw) {
        if (typeof entry === 'string') {
            const selector = entry.trim();
            if (selector) {
                actions.push({ selector, scope: 'item' });
            }
        } else if (entry && typeof entry === 'object' && typeof entry.selector === 'string') {
            const selector = entry.selector.trim();
            if (selector) {
                actions.push({
                    selector,
                    scope: entry.scope === 'page' ? 'page' : 'item',
                    filter: parseFilter(entry.filter),
                    onFilterFail: entry.onFilterFail === 'skip' ? 'skip' : 'abort',
                    waitFor: typeof entry.waitFor === 'string' ? entry.waitFor : '',
                    isFinally: entry.finally === true,
                });
            }
        }
    }
    return actions;
}

/** 单个选择器在录制 webview 内的实测结果 */
interface SelectorCheckResult {
    /** 展示用标签(如 listSelector / actionSelector / 字段「标题」) */
    key: string;
    selector: string;
    /** page=整页测;item=在首个列表项内测(镜像 extractor 的 item.locator(...).first()) */
    scope: 'page' | 'item';
    count: number;
    /** 选择器语法非法(querySelectorAll 抛错) */
    invalid: boolean;
    /** scope=item 但 listSelector 未命中、无列表项可测 */
    noItem?: boolean;
}

/**
 * 在录制 webview 内实测生成规则里的关键选择器命中数(DOM 与 AI 所见一致)。
 * 镜像 extractor 运行时语义:列表项内字段/动作/详情链接以「首个列表项」为根测。
 * 非法选择器记 invalid;执行失败返回空数组(不阻断生成,按非致命处理)。
 */
async function verifySelectors(rules: unknown): Promise<SelectorCheckResult[]> {
    const cfg = rules as {
        mode?: string;
        listSelector?: string;
        actionSelector?: string | Array<string | { selector?: string; scope?: string }>;
        detailLinkField?: string;
        fields?: Array<{ name?: string; selector?: string }>;
        detailFields?: Array<{ name?: string; selector?: string }>;
    };
    if (!cfg || typeof cfg !== 'object') {
        return [];
    }
    const checks: Array<{ key: string; selector: string; scope: 'page' | 'item' }> = [];
    const mode = cfg.mode;
    // 注入脚本据此整页测 listSelector 并取首项为根;list-detail 在详情页生成,无列表页可测,置空。
    let listSelector = typeof cfg.listSelector === 'string' ? cfg.listSelector.trim() : '';
    if (mode === 'list-detail') {
        // list-detail 规则在「详情页」上生成(AI 需读详情页 HTML 生成 detailFields)。
        // 列表页那套(listSelector/fields/详情入口)在生成 list 规则时已验过、详情页上必然 0 命中,
        // 故此处只在当前详情页整页校验 detailFields 是否命中,不再误验列表页选择器。
        listSelector = '';
        (cfg.detailFields ?? []).forEach((f) => {
            const sel = f && typeof f.selector === 'string' ? f.selector.trim() : '';
            if (sel) {
                checks.push({ key: `详情字段「${f.name ?? sel}」`, selector: sel, scope: 'page' });
            }
        });
    } else {
        // 字段选择器:single 在整页测,list 在项内测;留空=容器本身,跳过
        const fieldScope: 'page' | 'item' = mode === 'single' ? 'page' : 'item';
        (cfg.fields ?? []).forEach((f) => {
            const sel = f && typeof f.selector === 'string' ? f.selector.trim() : '';
            if (sel) {
                checks.push({ key: `字段「${f.name ?? sel}」`, selector: sel, scope: fieldScope });
            }
        });
        // 动作按钮:归一化为动作序列,逐个按各自 scope(项内/全局)校验;留空=点列表项本身,跳过
        if (mode === 'list-action') {
            const actions = normalizeActionSelector(cfg.actionSelector);
            actions.forEach((a, idx) => {
                const scopeLabel = a.scope === 'page' ? '全局' : '项内';
                const key = actions.length > 1 ? `动作${idx + 1}[${scopeLabel}]` : `actionSelector[${scopeLabel}]`;
                checks.push({ key, selector: a.selector, scope: a.scope });
            });
        }
    }

    const params = { listSelector, checks };
    // 注入一段自执行脚本:整页测 listSelector,再以首个列表项为根测各项内选择器
    const code =
        '(function(){' +
        'var p=' + JSON.stringify(params) + ';' +
        'function sc(root,sel){try{return{count:root.querySelectorAll(sel).length};}catch(e){return{invalid:true};}}' +
        'var out=[];var item=null;' +
        'if(p.listSelector){var lr=sc(document,p.listSelector);' +
        'out.push({key:"listSelector",selector:p.listSelector,scope:"page",count:lr.count||0,invalid:!!lr.invalid});' +
        'if(!lr.invalid){try{item=document.querySelector(p.listSelector);}catch(e){item=null;}}}' +
        'p.checks.forEach(function(c){' +
        'if(c.scope==="item"&&!item){out.push({key:c.key,selector:c.selector,scope:c.scope,count:0,invalid:false,noItem:true});return;}' +
        'var root=c.scope==="item"?item:document;var r=sc(root,c.selector);' +
        'out.push({key:c.key,selector:c.selector,scope:c.scope,count:r.count||0,invalid:!!r.invalid});});' +
        'return out;})()';
    try {
        const raw = await webview.executeJavaScript(code);
        return Array.isArray(raw) ? (raw as SelectorCheckResult[]) : [];
    } catch (e) {
        logLocal('选择器实测执行失败(按非致命处理):' + (e as Error).message, 'error');
        return [];
    }
}

/** 把实测结果汇成一行中文摘要(日志用) */
function summarizeChecks(checks: SelectorCheckResult[]): string {
    if (!checks.length) {
        return '(无可测选择器)';
    }
    return checks
        .map((c) => {
            const where = c.scope === 'item' ? '项内' : '整页';
            if (c.invalid) return `${c.key}(${where})非法选择器`;
            if (c.noItem) return `${c.key}(${where})无列表项可测`;
            return `${c.key}(${where})命中 ${c.count}`;
        })
        .join(';');
}

/**
 * 判定实测是否通过,并在未通过时给出喂回 AI 的中文反馈。
 * 规则:listSelector 必须命中>0;任何非法选择器算失败;
 * 有 listSelector 且命中时,项内选择器需至少一个命中;single 模式各字段需至少一个命中。
 */
function evaluateChecks(checks: SelectorCheckResult[]): { passed: boolean; feedback: string } {
    const fails: string[] = [];
    const listCheck = checks.find((c) => c.key === 'listSelector');
    if (listCheck) {
        if (listCheck.invalid) {
            fails.push(`listSelector \`${listCheck.selector}\` 是非法选择器`);
        } else if (listCheck.count === 0) {
            fails.push(`listSelector \`${listCheck.selector}\` 在当前页命中 0 个列表项`);
        }
    }
    // 非法的项内/整页选择器一律算失败
    checks
        .filter((c) => c.key !== 'listSelector' && c.invalid)
        .forEach((c) => fails.push(`${c.key} \`${c.selector}\` 是非法选择器`));

    const itemChecks = checks.filter((c) => c.scope === 'item');
    const listOk = !listCheck || (!listCheck.invalid && listCheck.count > 0);
    if (listOk && itemChecks.length > 0) {
        const anyHit = itemChecks.some((c) => !c.invalid && !c.noItem && c.count > 0);
        if (!anyHit) {
            const det = itemChecks.map((c) => `${c.key} \`${c.selector}\` 命中 0`).join(';');
            fails.push(`列表项内的选择器全部 0 命中(${det})`);
        }
    }
    // single 模式无 listSelector,各整页字段需至少一个命中
    if (!listCheck) {
        const pageChecks = checks.filter((c) => c.scope === 'page');
        if (pageChecks.length > 0 && !pageChecks.some((c) => !c.invalid && c.count > 0)) {
            fails.push('所有字段选择器在当前页 0 命中');
        }
    }

    if (!fails.length) {
        return { passed: true, feedback: '' };
    }
    const feedback = [
        '本轮各选择器实测:' + summarizeChecks(checks),
        '需修正:',
        ...fails.map((f) => '- ' + f),
        '请保持已命中的选择器尽量不变,只修正上面命中 0 / 非法的选择器,重新输出完整规则 JSON。',
    ].join('\n');
    return { passed: false, feedback };
}

// ===== AI 校正选择器 =====
// 让 selector-fix agent 看元素的真实 DOM 上下文,为脆弱选择器(随机 id / 框架动态类名)
// 重挑更稳定的选择器,并在真实录制 webview 里实测「唯一命中被标记的目标元素」后才落地。
// 元素定位:先试步骤当前选择器;失效则用步骤已存的语义指纹(aria/文本/href)重定位。

/** 定位结果 */
interface LocateSnapshot {
    found: boolean;
    /** 命中途径:selector / aria / text / href */
    via?: string;
    /** 目标元素 outerHTML(截断,不含临时标记) */
    outerHTML?: string;
    /** 祖先链摘要(从近到远) */
    ancestors?: string;
}

/**
 * 在录制 webview 内定位步骤对应的元素,给它打临时标记 data-macro-fix,并取上下文快照。
 * 先读 outerHTML 再打标记,保证发给 AI 的 HTML 不含标记。
 */
async function locateAndSnapshot(selector: string, fingerprint: unknown): Promise<LocateSnapshot> {
    const params = { selector, fingerprint: fingerprint ?? null };
    const code =
        '(function(){' +
        'var p=' + JSON.stringify(params) + ';var MARK="data-macro-fix";' +
        'try{var old=document.querySelectorAll("["+MARK+"]");for(var k=0;k<old.length;k++)old[k].removeAttribute(MARK);}catch(e){}' +
        'function q(sel){try{if(sel.indexOf("xpath=")===0){var xr=document.evaluate(sel.slice(6),document,null,7,null);var a=[];for(var i=0;i<xr.snapshotLength;i++){a.push(xr.snapshotItem(i));}return a;}return Array.prototype.slice.call(document.querySelectorAll(sel));}catch(e){return null;}}' +
        'function vis(el){if(!el||el.nodeType!==1)return false;var r=el.getBoundingClientRect();if(r.width<=0&&r.height<=0)return false;var s;try{s=window.getComputedStyle(el);}catch(e){return true;}if(!s)return true;if(s.display==="none"||s.visibility==="hidden"||s.opacity==="0")return false;return true;}' +
        'function uniqVisible(list){if(!list)return null;var v=list.filter(vis);if(v.length===1)return v[0];if(v.length===0&&list.length===1)return list[0];return null;}' +
        'var target=null,via="";' +
        'if(p.selector){var m=q(p.selector);if(m&&m.length===1){target=m[0];via="selector";}}' +
        'if(!target&&p.fingerprint){var fp=p.fingerprint;var got=null;' +
        'if(!got&&fp.ariaLabel){try{got=uniqVisible(Array.prototype.slice.call(document.querySelectorAll("[aria-label="+JSON.stringify(fp.ariaLabel)+"]")));}catch(e){}if(got)via="aria";}' +
        'if(!got&&fp.text){var tag=fp.tag||"*";var all;try{all=document.querySelectorAll(tag);}catch(e){all=document.querySelectorAll("*");}var bt=[];for(var i=0;i<all.length;i++){var el=all[i];var t=(el.textContent||"").replace(/\\s+/g," ").trim();if(t===fp.text)bt.push(el);}got=uniqVisible(bt);if(got)via="text";}' +
        'if(!got&&fp.href){try{got=uniqVisible(Array.prototype.slice.call(document.querySelectorAll("[href="+JSON.stringify(fp.href)+"]")));}catch(e){}if(got)via="href";}' +
        'if(got)target=got;}' +
        'if(!target)return{found:false};' +
        'var outer=target.outerHTML||"";if(outer.length>2000)outer=outer.slice(0,2000)+"…(截断)";' +
        'var lines=[];var node=target.parentElement;var depth=0;' +
        'while(node&&node.nodeType===1&&node.tagName.toLowerCase()!=="html"&&depth<6){' +
        'var seg=node.tagName.toLowerCase();if(node.id)seg+="#"+node.id;var attrs=[];' +
        '["role","aria-label","name","type","data-testid","data-test","data-cy"].forEach(function(a){var val=node.getAttribute&&node.getAttribute(a);if(val)attrs.push(a+"="+JSON.stringify(val));});' +
        'var cls=(node.className&&node.className.baseVal!==undefined)?node.className.baseVal:(typeof node.className==="string"?node.className:"");cls=(cls||"").trim();' +
        'var line=seg;if(attrs.length)line+=" ["+attrs.join(" ")+"]";if(cls)line+=" class=\\""+cls.split(/\\s+/).slice(0,6).join(" ")+"\\"";' +
        'lines.push(line);node=node.parentElement;depth++;}' +
        'target.setAttribute(MARK,"1");' +
        'return{found:true,via:via,outerHTML:outer,ancestors:lines.join("\\n")};})()';
    try {
        const raw = await webview.executeJavaScript(code);
        return (raw && typeof raw === 'object' ? raw : { found: false }) as LocateSnapshot;
    } catch (e) {
        logLocal('定位元素失败(按未找到处理):' + (e as Error).message, 'error');
        return { found: false };
    }
}

/**
 * 实测校正后的选择器:必须恰好命中 1 个且命中了被标记的目标元素。
 * acceptClickable=true(点击步骤)时,命中目标的可点击祖先/后代亦算通过(与离线判定同规则)。
 */
async function verifyFixed(
    selector: string,
    acceptClickable: boolean
): Promise<{ count: number; ok: boolean; invalid: boolean }> {
    const code =
        '(function(){var p=' + JSON.stringify({ selector, acceptClickable }) + ';var MARK="data-macro-fix";' +
        'function q(sel){try{if(sel.indexOf("xpath=")===0){var xr=document.evaluate(sel.slice(6),document,null,7,null);var a=[];for(var i=0;i<xr.snapshotLength;i++){a.push(xr.snapshotItem(i));}return a;}return Array.prototype.slice.call(document.querySelectorAll(sel));}catch(e){return null;}}' +
        'function act(el){var t=el.tagName?el.tagName.toLowerCase():"";if(t==="a"||t==="button")return true;var r=(el.getAttribute&&el.getAttribute("role"))||"";return ["button","link","tab","menuitem","option","checkbox","radio","switch"].indexOf(r)>=0;}' +
        'function hit(mm,tt){if(mm===tt)return true;if(!p.acceptClickable)return false;if(mm.contains(tt)&&act(mm))return true;if(tt.contains(mm))return true;return false;}' +
        'var m=q(p.selector);if(m===null)return{invalid:true,count:0,ok:false};' +
        'var marked=null;try{marked=document.querySelector("["+MARK+"]");}catch(e){}' +
        'return{count:m.length,ok:(m.length===1&&!!marked&&hit(m[0],marked)),invalid:false};})()';
    try {
        const raw = await webview.executeJavaScript(code);
        const r = (raw && typeof raw === 'object' ? raw : {}) as { count?: number; ok?: boolean; invalid?: boolean };
        return { count: r.count ?? 0, ok: !!r.ok, invalid: !!r.invalid };
    } catch {
        return { count: 0, ok: false, invalid: false };
    }
}

/** 清除页面上的临时校正标记(finally 必调) */
async function clearFixMarker(): Promise<void> {
    try {
        await webview.executeJavaScript(
            '(function(){try{var els=document.querySelectorAll("[data-macro-fix]");for(var i=0;i<els.length;i++)els[i].removeAttribute("data-macro-fix");}catch(e){}return true;})()'
        );
    } catch {
        // 非致命
    }
}

/**
 * 在录制 webview 内定位步骤对应的元素并「闪一下高亮」(帮用户看清某步点/填/等待的是哪个元素)。
 * 复用 locateAndSnapshot 的定位内核(selector 的 xpath=/CSS 分诊 + fingerprint aria/text/href 三路 + 可见性去重),
 * 命中后注入珊瑚色 outline 高亮 + scrollIntoView + 2.5s 后移除;未命中/异常返回 {found:false}。
 */
async function highlightInWebview(selector: string, fingerprint: unknown): Promise<{ found: boolean; via?: string }> {
    const params = { selector: selector || '', fingerprint: fingerprint ?? null };
    const code =
        '(function(){' +
        'var p=' + JSON.stringify(params) + ';' +
        'function q(sel){try{if(sel.indexOf("xpath=")===0){var xr=document.evaluate(sel.slice(6),document,null,7,null);var a=[];for(var i=0;i<xr.snapshotLength;i++){a.push(xr.snapshotItem(i));}return a;}return Array.prototype.slice.call(document.querySelectorAll(sel));}catch(e){return null;}}' +
        'function vis(el){if(!el||el.nodeType!==1)return false;var r=el.getBoundingClientRect();if(r.width<=0&&r.height<=0)return false;var s;try{s=window.getComputedStyle(el);}catch(e){return true;}if(!s)return true;if(s.display==="none"||s.visibility==="hidden"||s.opacity==="0")return false;return true;}' +
        'function uniqVisible(list){if(!list)return null;var v=list.filter(vis);if(v.length===1)return v[0];if(v.length===0&&list.length===1)return list[0];return null;}' +
        'var target=null,via="";' +
        'if(p.selector){var m=q(p.selector);if(m&&m.length===1){target=m[0];via="selector";}}' +
        'if(!target&&p.fingerprint){var fp=p.fingerprint;var got=null;' +
        'if(!got&&fp.ariaLabel){try{got=uniqVisible(Array.prototype.slice.call(document.querySelectorAll("[aria-label="+JSON.stringify(fp.ariaLabel)+"]")));}catch(e){}if(got)via="aria";}' +
        'if(!got&&fp.text){var tag=fp.tag||"*";var all;try{all=document.querySelectorAll(tag);}catch(e){all=document.querySelectorAll("*");}var bt=[];for(var i=0;i<all.length;i++){var el=all[i];var t=(el.textContent||"").replace(/\\s+/g," ").trim();if(t===fp.text)bt.push(el);}got=uniqVisible(bt);if(got)via="text";}' +
        'if(!got&&fp.href){try{got=uniqVisible(Array.prototype.slice.call(document.querySelectorAll("[href="+JSON.stringify(fp.href)+"]")));}catch(e){}if(got)via="href";}' +
        'if(got)target=got;}' +
        'if(!target)return{found:false};' +
        'try{var HLID="__macro_hl_style__";if(!document.getElementById(HLID)){var st=document.createElement("style");st.id=HLID;st.textContent=".__macro_hl__{outline:3px solid #ff7a59 !important;outline-offset:-2px !important;background:rgba(255,122,89,.18) !important;}";document.documentElement.appendChild(st);}' +
        'var prev=document.querySelectorAll(".__macro_hl__");for(var j=0;j<prev.length;j++)prev[j].classList.remove("__macro_hl__");' +
        'target.classList.add("__macro_hl__");' +
        'try{target.scrollIntoView({block:"center",inline:"center"});}catch(e){}' +
        'setTimeout(function(){try{target.classList.remove("__macro_hl__");}catch(e){}},2500);}catch(e){}' +
        'return{found:true,via:via};})()';
    try {
        const raw = await webview.executeJavaScript(code);
        return (raw && typeof raw === 'object' ? raw : { found: false }) as { found: boolean; via?: string };
    } catch (e) {
        logLocal('高亮元素失败(按未找到处理):' + (e as Error).message, 'error');
        return { found: false };
    }
}

/** 让录制 webview 导航到某 URL(不追加 goto 步骤;供「点步骤→跳到来源页」用) */
function navigateWebview(url: string): void {
    addressInput.value = url;
    webview.src = url;
}

/** 宽松比较两个 URL 是否指向同一页(忽略尾斜杠与 hash),用于判断是否已在目标页 */
function sameUrl(a: string, b: string): boolean {
    const norm = (u: string): string => {
        try {
            const x = new URL(u);
            return x.origin + x.pathname.replace(/\/+$/, '') + x.search;
        } catch {
            return (u || '').replace(/#.*$/, '').replace(/\/+$/, '');
        }
    };
    return !!a && !!b && norm(a) === norm(b);
}

/** 导航到 url,加载完成后重试一次高亮(dom-ready 触发 + 8s 超时兜底,只执行一次) */
function navigateAndRetryHighlight(url: string, selector: string, fingerprint: unknown, i: number): void {
    navigateWebview(url);
    let done = false;
    const onReady = (): void => {
        void attempt();
    };
    const attempt = async (): Promise<void> => {
        if (done) return;
        done = true;
        webview.removeEventListener('dom-ready', onReady);
        const res = await highlightInWebview(selector, fingerprint);
        if (res.found) {
            logLocal(`已跳转到来源页面并标记第 ${i + 1} 步的元素。`);
        } else {
            logLocal(`已跳转到来源页面,但仍未找到第 ${i + 1} 步的元素(可能需要展开菜单/特定操作后它才会出现)。`, 'error');
        }
    };
    webview.addEventListener('dom-ready', onReady);
    setTimeout(() => {
        void attempt();
    }, 8000);
}

/**
 * 点击某步骤时,在录制 webview 里高亮它对应的元素。当前页找不到 → 用步骤来源 URL 自动跳转后重试;
 * 录制中仅提示不跳转(避免 dom-ready 重挂录制器等副作用)。
 */
async function locateStepOnPage(i: number): Promise<void> {
    const step = steps[i] as Record<string, unknown> | undefined;
    if (!step) return;
    const selector = typeof step.selector === 'string' ? step.selector : '';
    const fingerprint = step.fingerprint ?? null;
    if (!selector && !fingerprint) {
        logLocal(`第 ${i + 1} 步没有可定位的页面元素。`);
        return;
    }
    const res = await highlightInWebview(selector, fingerprint);
    if (res.found) {
        logLocal(`已在页面上标记第 ${i + 1} 步的元素。`);
        return;
    }
    // 当前页未找到:尝试跳到该步来源页面(继承组 URL / 录制来源 / goto 自身 url)
    const target =
        stepUrls[i] ||
        (typeof step.recordedUrl === 'string' ? step.recordedUrl : '') ||
        (step.type === 'goto' && typeof step.url === 'string' ? step.url : '');
    if (!target) {
        logLocal(`第 ${i + 1} 步:当前页找不到该元素(此步无记录来源页面,请手动打开对应页面再试)。`, 'error');
        return;
    }
    if (recording) {
        logLocal(`第 ${i + 1} 步:当前页找不到该元素;录制中不自动跳转。该元素录制于 ${friendlyUrl(target)}。`, 'error');
        return;
    }
    if (sameUrl(safeGetUrl(), target)) {
        logLocal(`第 ${i + 1} 步:已在来源页面但找不到该元素(可能需要展开菜单/滚动等特定操作后它才会出现)。`, 'error');
        return;
    }
    logLocal(`第 ${i + 1} 步:元素不在当前页,正在跳转到来源页面 ${friendlyUrl(target)} 后重试标记…`);
    navigateAndRetryHighlight(target, selector, fingerprint, i);
}

// ===== 批量持久多色高亮 =====
const markStatusEl = byId<HTMLSpanElement>('mark-status');
const markClearBtn = byId<HTMLButtonElement>('mark-clear');
if (markClearBtn) {
    markClearBtn.addEventListener('click', () => clearAllMarks());
}

/**
 * 批量在录制 webview 内「持久」高亮多个元素,每个用自己的颜色。复用单步定位内核
 * (q/vis/uniqVisible/指纹三路),但:①不自动消失(无 setTimeout);②一次多个;
 * ③颜色作用于元素自身(CSS 变量 --bhl-c/--bhl-bg),故随滚动天然跟随、无需覆盖层。
 * 每次调用先清掉上一轮全部批量高亮再重注入(幂等);items 为空即清空页面。
 * 返回 {applied,total}:applied=实际命中并高亮数,total=传入本页项数。
 */
async function applyBatchHighlightInWebview(
    items: { selector: string; fingerprint: unknown; color: string; bg: string }[]
): Promise<{ applied: number; total: number }> {
    const code =
        '(function(){' +
        'var items=' + JSON.stringify(items) + ';' +
        'function q(sel){try{if(!sel)return null;if(sel.indexOf("xpath=")===0){var xr=document.evaluate(sel.slice(6),document,null,7,null);var a=[];for(var i=0;i<xr.snapshotLength;i++){a.push(xr.snapshotItem(i));}return a;}return Array.prototype.slice.call(document.querySelectorAll(sel));}catch(e){return null;}}' +
        'function vis(el){if(!el||el.nodeType!==1)return false;var r=el.getBoundingClientRect();if(r.width<=0&&r.height<=0)return false;var s;try{s=window.getComputedStyle(el);}catch(e){return true;}if(!s)return true;if(s.display==="none"||s.visibility==="hidden"||s.opacity==="0")return false;return true;}' +
        'function uniqVisible(list){if(!list)return null;var v=list.filter(vis);if(v.length===1)return v[0];if(v.length===0&&list.length===1)return list[0];return null;}' +
        'function locate(sel,fp){var target=null;if(sel){var m=q(sel);if(m&&m.length===1){target=m[0];}}' +
        'if(!target&&fp){var got=null;' +
        'if(!got&&fp.ariaLabel){try{got=uniqVisible(Array.prototype.slice.call(document.querySelectorAll("[aria-label="+JSON.stringify(fp.ariaLabel)+"]")));}catch(e){}}' +
        'if(!got&&fp.text){var tag=fp.tag||"*";var all;try{all=document.querySelectorAll(tag);}catch(e){all=document.querySelectorAll("*");}var bt=[];for(var i=0;i<all.length;i++){var el=all[i];var t=(el.textContent||"").replace(/\\s+/g," ").trim();if(t===fp.text)bt.push(el);}got=uniqVisible(bt);}' +
        'if(!got&&fp.href){try{got=uniqVisible(Array.prototype.slice.call(document.querySelectorAll("[href="+JSON.stringify(fp.href)+"]")));}catch(e){}}' +
        'if(got)target=got;}return target;}' +
        'try{var SID="__macro_bhl_style__";if(!document.getElementById(SID)){var st=document.createElement("style");st.id=SID;st.textContent=".__macro_bhl__{outline:3px solid var(--bhl-c,#ff7a59) !important;outline-offset:-2px !important;background:var(--bhl-bg,transparent) !important;}";document.documentElement.appendChild(st);}' +
        'var prev=document.querySelectorAll(".__macro_bhl__");for(var j=0;j<prev.length;j++){prev[j].classList.remove("__macro_bhl__");try{prev[j].style.removeProperty("--bhl-c");prev[j].style.removeProperty("--bhl-bg");}catch(e){}}' +
        'var applied=0;for(var k=0;k<items.length;k++){var it=items[k];var t=locate(it.selector,it.fingerprint);if(!t)continue;t.classList.add("__macro_bhl__");try{t.style.setProperty("--bhl-c",it.color);t.style.setProperty("--bhl-bg",it.bg);}catch(e){}applied++;}' +
        'return{applied:applied,total:items.length};}catch(e){return{applied:0,total:items.length};}})()';
    try {
        const raw = await webview.executeJavaScript(code);
        return (raw && typeof raw === 'object' ? raw : { applied: 0, total: items.length }) as { applied: number; total: number };
    } catch (e) {
        logLocal('批量高亮失败:' + (e as Error).message, 'error');
        return { applied: 0, total: items.length };
    }
}

/** 重算当前页应显示的批量高亮并注入 webview,同时刷新状态栏(其它页/本页未命中计数) */
async function applyBatchHighlights(): Promise<void> {
    const urls = computeStepUrls();
    const cur = safeGetUrl();
    const items: { selector: string; fingerprint: unknown; color: string; bg: string }[] = [];
    let offPage = 0;
    steps.forEach((s, i) => {
        const color = markedColors.get(s);
        if (!color) return;
        if (sameUrl(urls[i], cur)) {
            const rec = s as Record<string, unknown>;
            const selector = typeof rec.selector === 'string' ? rec.selector : '';
            items.push({ selector, fingerprint: rec.fingerprint ?? null, color, bg: hexToRgba(color, 0.14) });
        } else {
            offPage++;
        }
    });
    const res = await applyBatchHighlightInWebview(items);
    updateMarkStatus(res.applied, offPage, items.length - res.applied);
}

/** 刷新「已录制的操作」工具条的标记状态文案 */
function updateMarkStatus(onPage: number, offPage: number, missing: number): void {
    const total = markedColors.size;
    if (markStatusEl) {
        if (total === 0) {
            markStatusEl.textContent = '点步骤行尾 📌 标记,多个标记会用不同颜色同时在页面高亮';
            markStatusEl.classList.add('empty');
        } else {
            let txt = `已标记 ${total} 个 · 本页亮 ${onPage}`;
            if (missing > 0) txt += ` · 本页未找到 ${missing}`;
            if (offPage > 0) txt += ` · 其它页 ${offPage}`;
            markStatusEl.textContent = txt;
            markStatusEl.classList.remove('empty');
        }
    }
    if (markClearBtn) markClearBtn.style.display = total > 0 ? '' : 'none';
}

/** 切换某步骤的标记(持久高亮/取消);保留列表滚动位置,重绘并重注入高亮 */
function toggleMark(step: Step): void {
    if (markedColors.has(step)) {
        markedColors.delete(step);
    } else {
        markedColors.set(step, pickMarkColor());
    }
    const keepScroll = stepsEl.scrollTop;
    renderSteps(); // 重绘行 📌/色点 + 分组头徽标;标记不在 steps JSON,不触发撤销/自动保存
    stepsEl.scrollTop = keepScroll;
    void applyBatchHighlights();
}

/** 清除全部标记(列表 + 页面) */
function clearAllMarks(): void {
    if (markedColors.size === 0) return;
    markedColors.clear();
    const keepScroll = stepsEl.scrollTop;
    renderSteps();
    stepsEl.scrollTop = keepScroll;
    void applyBatchHighlights();
}

/** 选择器是否用了「随交互/校验实时变化」的易变状态属性——这类选择器录制态≠回放态,会命中 0 个致超时 */
function hasVolatileAttr(selector: string): boolean {
    return /\[\s*@?(?:aria-(?:invalid|expanded|selected|checked|pressed|busy|disabled|current)|value)\b/i.test(selector);
}

/** 元素是否「可点击」(点击语义的祖先白名单):tag=a/button 或 role∈交互角色集 */
function isActionable(el: Element): boolean {
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'a' || tag === 'button') {
        return true;
    }
    const role = (el.getAttribute && el.getAttribute('role')) || '';
    return ['button', 'link', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'switch'].indexOf(role) >= 0;
}

/**
 * 命中元素 match 是否算「命中了目标 target」。
 * - 严格:match===target。
 * - 点击步骤放宽(acceptClickable):还接受「match 是目标的可点击祖先」或「match 是目标内后代」——
 *   点外层 role=button 与点里层 span 对点击等效;用「可点击」把关,挡掉仅仅包含目标的大容器。
 */
function matchHitsTarget(match: Element, target: Element, acceptClickable: boolean): boolean {
    if (match === target) {
        return true;
    }
    if (!acceptClickable) {
        return false;
    }
    if (match.contains(target) && isActionable(match)) {
        return true; // 可点击祖先
    }
    if (target.contains(match)) {
        return true; // 目标内后代
    }
    return false;
}

/**
 * 离线验证:在录制时抓的邻域子树(contextHtml,目标带 data-macro-cap 标记)里,
 * 校验 AI 新选择器是否「唯一命中且命中了目标」。纯 DOMParser,无 webview、与当前页无关。
 * acceptClickable=true(点击步骤)时,命中目标的可点击祖先/后代亦算通过。
 */
function verifyAgainstCapture(
    selector: string,
    cap: StepCapture,
    acceptClickable: boolean
): { count: number; ok: boolean; invalid: boolean } {
    let doc: Document;
    try {
        doc = new DOMParser().parseFromString(cap.contextHtml, 'text/html');
    } catch {
        return { count: 0, ok: false, invalid: false };
    }
    const target = doc.querySelector('[data-macro-cap]');
    let matches: Element[];
    try {
        if (selector.indexOf('xpath=') === 0) {
            const xr = doc.evaluate(selector.slice(6), doc, null, 7, null);
            matches = [];
            for (let i = 0; i < xr.snapshotLength; i += 1) {
                matches.push(xr.snapshotItem(i) as Element);
            }
        } else {
            matches = Array.from(doc.querySelectorAll(selector));
        }
    } catch {
        return { count: 0, ok: false, invalid: true };
    }
    const ok = matches.length === 1 && !!target && matchHitsTarget(matches[0], target, acceptClickable);
    return { count: matches.length, ok, invalid: false };
}

/**
 * 离线校正(方案 A 主路径):用录制时抓的上下文喂 AI、离线验证,与当前页无关。
 * 元素身份未变故保留原 fingerprint;成功更新 step.selector。
 */
async function fixWithCapture(
    index: number,
    step: Step,
    selector: string,
    cap: StepCapture
): Promise<'fixed' | 'fail'> {
    const reason = '当前选择器疑似含框架动态类名 / 随机 id,回放易失效';
    let feedback: string | undefined;
    let sessionKey: string | undefined;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        const res = await window.electronAPI.aiFixSelector({
            current: selector,
            reason,
            elementHtml: cap.outerHTML,
            ancestors: cap.ancestors,
            feedback,
            sessionKey,
        });
        if (!res.ok || !res.selector) {
            logLocal(`步骤 #${index + 1} AI 校正失败:${res.error || '未返回选择器'}`, 'error');
            return 'fail';
        }
        sessionKey = res.sessionKey ?? sessionKey;
        if (hasVolatileAttr(res.selector)) {
            feedback = `选择器 \`${res.selector}\` 用了随交互/校验变化的易变状态属性(如 aria-invalid/value 等),回放时该状态不存在会命中 0 个导致超时。请改用 data-*/id/name/aria-label/可见文本 等稳定锚点重挑。`;
            logLocal(`步骤 #${index + 1} 第 ${attempt} 轮返回含易变状态属性的选择器,带反馈重挑……`);
            continue;
        }
        const v = verifyAgainstCapture(res.selector, cap, step.type === 'click');
        if (v.ok) {
            const old = String(step.selector);
            step.selector = res.selector;
            renderSteps();
            logLocal(`步骤 #${index + 1} 选择器已校正(离线,${attempt} 轮):${old} → ${res.selector}`);
            return 'fixed';
        }
        if (v.invalid) {
            feedback = `选择器 \`${res.selector}\` 是非法选择器,请重挑。`;
        } else if (v.count === 0) {
            feedback = `选择器 \`${res.selector}\` 在给定的元素上下文里命中 0 个(可能引用了上下文之外的锚点),请只用提供的 outerHTML / 祖先链里真实出现的稳定特征,确保唯一命中目标元素。`;
        } else if (v.count > 1) {
            feedback = `选择器 \`${res.selector}\` 命中了 ${v.count} 个元素(不唯一),请缩小到只命中目标元素。`;
        } else {
            feedback = `选择器 \`${res.selector}\` 命中的不是目标元素,请重挑唯一命中目标元素的稳定选择器。`;
        }
        logLocal(`步骤 #${index + 1} 第 ${attempt} 轮离线实测未通过,带反馈重挑……`);
    }
    logLocal(`步骤 #${index + 1} 三轮仍未校正,保留原选择器,请人工核对。`, 'error');
    return 'fail';
}

/** 回退路径(旧宏/无录制上下文):在当前 webview 实时 DOM 上定位+校正(依赖对应页面已加载) */
async function fixWithLiveDom(index: number, step: Step, selector: string): Promise<'fixed' | 'skip' | 'fail'> {
    const snap = await locateAndSnapshot(selector, step.fingerprint);
    if (!snap.found || !snap.outerHTML) {
        logLocal(`步骤 #${index + 1}(${describeStep(step)}):无录制上下文,且当前页找不到该元素,已跳过(请先把对应页面/状态加载到浏览器里,或重录以获得离线上下文)。`);
        return 'skip';
    }
    try {
        const reason = '当前选择器疑似含框架动态类名 / 随机 id,回放易失效';
        let feedback: string | undefined;
        let sessionKey: string | undefined;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
            const res = await window.electronAPI.aiFixSelector({
                current: selector,
                reason,
                elementHtml: snap.outerHTML,
                ancestors: snap.ancestors,
                feedback,
                sessionKey,
            });
            if (!res.ok || !res.selector) {
                logLocal(`步骤 #${index + 1} AI 校正失败:${res.error || '未返回选择器'}`, 'error');
                return 'fail';
            }
            sessionKey = res.sessionKey ?? sessionKey;
            if (hasVolatileAttr(res.selector)) {
                feedback = `选择器 \`${res.selector}\` 用了随交互/校验变化的易变状态属性(如 aria-invalid/value 等),回放时该状态不存在会命中 0 个导致超时。请改用 data-*/id/name/aria-label/可见文本 等稳定锚点重挑。`;
                logLocal(`步骤 #${index + 1} 第 ${attempt} 轮返回含易变状态属性的选择器,带反馈重挑……`);
                continue;
            }
            const v = await verifyFixed(res.selector, step.type === 'click');
            if (v.ok) {
                const old = String(step.selector);
                step.selector = res.selector;
                renderSteps();
                logLocal(`步骤 #${index + 1} 选择器已校正(${attempt} 轮):${old} → ${res.selector}`);
                return 'fixed';
            }
            if (v.invalid) {
                feedback = `选择器 \`${res.selector}\` 是非法选择器,请重挑。`;
            } else if (v.count === 0) {
                feedback = `选择器 \`${res.selector}\` 在当前页命中 0 个,请重挑唯一命中目标元素的稳定选择器。`;
            } else if (v.count > 1) {
                feedback = `选择器 \`${res.selector}\` 命中了 ${v.count} 个元素(不唯一),请缩小到只命中目标元素。`;
            } else {
                feedback = `选择器 \`${res.selector}\` 命中的不是目标元素,请重挑唯一命中目标元素的稳定选择器。`;
            }
            logLocal(`步骤 #${index + 1} 第 ${attempt} 轮实测未通过,带反馈重挑……`);
        }
        logLocal(`步骤 #${index + 1} 三轮仍未校正,保留原选择器,请人工核对。`, 'error');
        return 'fail';
    } finally {
        await clearFixMarker();
    }
}

/**
 * 对单个步骤做 AI 选择器校正。
 * 有录制上下文(方案 A)→ 离线校正(与当前页无关);无 → 回退实时 DOM(旧宏,需先导航到对应页)。
 */
async function fixStepSelector(index: number): Promise<'fixed' | 'skip' | 'fail'> {
    const step = steps[index];
    const selector = step && step.selector;
    if (typeof selector !== 'string' || !selector) {
        return 'skip';
    }
    const cap = captureOf(step);
    if (cap) {
        return fixWithCapture(index, step, selector, cap);
    }
    return fixWithLiveDom(index, step, selector);
}

// ===== 批量 AI 校正(当前宏所有带选择器的步骤)=====
let fixingAll = false;

/** 批量校正忙态:禁用按钮并切文案 */
function setFixBusy(busy: boolean): void {
    fixingAll = busy;
    aiFixAllBtn.disabled = busy;
    aiFixAllBtn.textContent = busy ? '校正中…' : '🤖 校正全部选择器';
}

/**
 * 遍历当前宏所有带选择器的步骤,逐个 AI 校正。复用单步 fixStepSelector(自动分流:
 * 有录制上下文 → 离线校正、与当前页无关;无上下文 → 回退实时 DOM,当前页找不到元素则计入「跳过」)。
 */
async function fixAllSelectors(): Promise<void> {
    if (fixingAll) {
        return;
    }
    if (recording) {
        logLocal('录制中不能批量校正选择器,请先停止录制。', 'error');
        return;
    }
    const targets: number[] = [];
    steps.forEach((s, i) => {
        if (typeof (s as { selector?: unknown }).selector === 'string' && (s as { selector?: string }).selector) {
            targets.push(i);
        }
    });
    if (!targets.length) {
        logLocal('没有带选择器的步骤可校正。');
        return;
    }
    setFixBusy(true);
    logLocal(`开始 AI 批量校正选择器:共 ${targets.length} 个带选择器的步骤……`);
    let fixed = 0;
    let skip = 0;
    let fail = 0;
    try {
        for (let k = 0; k < targets.length; k += 1) {
            const i = targets[k];
            logLocal(`[${k + 1}/${targets.length}] 正在校正步骤 #${i + 1}……`);
            const r = await fixStepSelector(i);
            if (r === 'fixed') {
                fixed += 1;
            } else if (r === 'skip') {
                skip += 1;
            } else {
                fail += 1;
            }
        }
    } finally {
        setFixBusy(false);
    }
    const tail = autosaveEnabled() && currentMacroPath ? '(改动会自动保存)' : '(改动尚未落盘,请点「保存宏」)';
    logLocal(`AI 批量校正完成:校正 ${fixed} 个、跳过 ${skip} 个、未成功 ${fail} 个。${tail}`);
}

aiFixAllBtn.addEventListener('click', async () => {
    if (fixingAll || recording) {
        return;
    }
    const n = steps.filter(
        (s) =>
            typeof (s as { selector?: unknown }).selector === 'string' &&
            (s as { selector?: string }).selector,
    ).length;
    if (!n) {
        logLocal('没有带选择器的步骤可校正。');
        return;
    }
    const ok = await confirmDialog({
        title: '校正全部选择器',
        message: `将用 AI 逐个校正当前宏中 ${n} 个带选择器的步骤。\n有录制上下文的步骤离线校正,无上下文的需先在浏览器打开对应页面。\n确定继续?`,
        okText: '开始校正',
        cancelText: '取消',
    });
    if (ok) {
        void fixAllSelectors();
    }
});

aiGenerateBtn.addEventListener('click', async () => {
    const url = safeGetUrl();
    if (!url || url === 'about:blank') {
        logLocal('请先在上方打开一个网页,再用 AI 生成规则。', 'error');
        return;
    }
    let html = '';
    try {
        html = await getPageHtml();
    } catch (e) {
        logLocal('获取页面 HTML 失败:' + (e as Error).message, 'error');
        return;
    }
    if (!html) {
        logLocal('当前页面 HTML 为空,无法生成规则。', 'error');
        return;
    }

    const requirement = aiRequirementInput.value.trim();
    const profileId = aiProfileSel.value || undefined;
    const mode = aiModeSel.value as 'single' | 'list' | 'list-detail' | 'list-action';

    // list-detail 必须以现有合法 list 规则为基础;生成时兜底校验
    let baseRules: Record<string, unknown> | undefined;
    let detailLinkField = '';
    if (mode === 'list-detail') {
        const base = parseValidListRules();
        if (!base) {
            logLocal('「列表+详情」模式需要先在「提取规则」框中填入合法的 mode=list 规则(含 listSelector 与 fields),生成已取消。', 'error');
            return;
        }
        // 基础可能本就是 list-detail(加载旧宏后),归一为 list 形再喂 agent,
        // 避免把 detailFields/detailLinkField 当作「现有 list 规则」干扰提示词。
        baseRules =
            base.mode === 'list-detail'
                ? { mode: 'list', listSelector: base.listSelector, fields: base.fields }
                : base;
        // 详情入口字段由用户从 fields 中选定(取代 AI 生成的详情链接选择器)
        detailLinkField = aiDetailLinkFieldSel.value || '';
        if (!detailLinkField) {
            logLocal('「列表+详情」模式需要先在「详情页入口字段」下拉中选择一个指向详情页链接的字段,生成已取消。', 'error');
            return;
        }
    }

    aiStatusEl.classList.remove('ok', 'err');
    setAiBusy(true);
    aiStatusEl.textContent = '正在请求 AI,请稍候……';
    logLocal(`AI 提取:已抓取页面 HTML(${html.length} 字符),目标模式「${mode}」,提交「${profileId ?? '默认'}」生成规则……`);
    try {
        // 自检回路:生成 → 在录制 webview 内实测选择器 → 未命中则带反馈复用同一会话重生成
        const maxAttempts = 3; // 首轮 + 最多 2 次修复
        let feedback: string | undefined;
        let sessionKey: string | undefined;
        let lastRules: unknown = null;
        let lastLabel = '';
        let lastChecks: SelectorCheckResult[] = [];
        let passed = false;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            if (attempt > 1) {
                aiStatusEl.textContent = `选择器实测未通过,正在反馈重生成(第 ${attempt - 1} 次修复)……`;
                logLocal(`选择器实测未全部命中,带反馈请求 AI 修正(第 ${attempt - 1} 次)……`);
            }
            const res = await window.electronAPI.aiGenerateExtract({
                requirement,
                html,
                profileId,
                mode,
                baseRules,
                feedback,
                sessionKey,
            });
            if (!res.ok || !res.rules) {
                // 生成本身失败(网络/解析等):不再重试,直接报错退出
                aiStatusEl.classList.add('err');
                aiStatusEl.textContent = '生成失败,详见日志。';
                logLocal(`AI 提取失败:${res.error ?? '未知错误'}`, 'error');
                if (res.raw) {
                    logLocal('模型原始回复:' + res.raw.slice(0, 500), 'error');
                }
                return; // finally 复位忙态
            }
            sessionKey = res.sessionKey ?? sessionKey; // 复用同一 agent 会话,保留修复上下文
            lastRules = res.rules;
            lastLabel = res.profileLabel;

            // list-detail:把用户选定的详情入口字段写入规则(AI 不再生成详情链接),
            // 并清掉模型可能误输出的旧字段,保证实测与落地的都是新结构。
            if (mode === 'list-detail' && lastRules && typeof lastRules === 'object') {
                const r = lastRules as Record<string, unknown>;
                r.detailLinkField = detailLinkField;
                delete r.detailLinkSelector;
            }

            const checks = await verifySelectors(lastRules);
            lastChecks = checks;
            logLocal('选择器实测:' + summarizeChecks(checks));
            const evald = evaluateChecks(checks);
            if (evald.passed) {
                passed = true;
                break;
            }
            feedback = evald.feedback;
        }

        // 落地:无论是否通过都填入最后一版(失败不致命,便于人工接力修改)
        if (lastRules) {
            extractInput.value = JSON.stringify(lastRules, null, 4);
            refreshAiModeOptions();
            refreshListActionEditor();
        }
        // list-detail:本次在详情页只校验 detailFields;详情入口字段在回放(列表页)时按其
        // selector 取 href 生效,此处无列表页可测,故只作 info 说明,不再误报「取不到 href」。
        if (mode === 'list-detail') {
            logLocal(
                `说明:详情页入口字段「${detailLinkField}」将在回放时于列表页生效(取该字段的 href 进详情页),` +
                    '本次仅在当前详情页校验详情字段,不校验列表页选择器。'
            );
        }
        if (passed) {
            aiStatusEl.classList.add('ok');
            aiStatusEl.textContent = `已生成并实测通过(${lastLabel}),规则已填入上方。`;
            logLocal(`AI 提取成功且选择器实测通过(${lastLabel}),规则已填入「提取规则」,可直接点「运行宏」。`);
        } else {
            aiStatusEl.classList.add('err');
            aiStatusEl.textContent = '已生成但选择器实测未全部命中,已填入上方,请人工核对。';
            logLocal(
                `选择器实测在 ${maxAttempts} 次内仍未全部命中,已填入最后一版规则,请人工核对选择器(末轮实测:${summarizeChecks(lastChecks)})`,
                'error'
            );
        }
    } catch (e) {
        aiStatusEl.classList.add('err');
        aiStatusEl.textContent = '生成异常,详见日志。';
        logLocal('AI 提取调用异常:' + (e as Error).message, 'error');
    } finally {
        setAiBusy(false);
    }
});

// 上传 ai-config.json:主进程弹文件框 + 校验,通过则覆盖生效并刷新下拉
aiImportBtn.addEventListener('click', async () => {
    aiImportBtn.disabled = true;
    try {
        const res = await window.electronAPI.importAiConfig();
        if (res.canceled) {
            return; // 用户取消,静默
        }
        if (res.ok) {
            await loadAiProfiles();
            aiStatusEl.classList.remove('err');
            aiStatusEl.classList.add('ok');
            aiStatusEl.textContent = `配置已更新(共 ${res.profileCount} 个配置档)。`;
            logLocal(`AI 配置已更新并生效,共 ${res.profileCount} 个配置档。`);
        } else {
            aiStatusEl.classList.remove('ok');
            aiStatusEl.classList.add('err');
            aiStatusEl.textContent = '上传配置校验失败,详见日志。';
            logLocal('上传的 ai-config.json 校验失败:' + (res.error ?? '未知错误'), 'error');
        }
    } catch (e) {
        logLocal('上传 ai-config.json 异常:' + (e as Error).message, 'error');
    } finally {
        aiImportBtn.disabled = false;
    }
});

// ===== webview 事件 =====
webview.addEventListener('dom-ready', () => {
    const url = safeGetUrl();
    if (url) {
        addressInput.value = url;
    }
    if (recording) {
        armRecorder(true); // 导航后重新武装录制器
    }
    // 拾取期间发生导航:preload 随旧文档销毁,picker 状态已失效,丢弃悬挂的回调
    if (pendingPick) {
        pendingPick = null;
        logLocal('页面已跳转,元素拾取已取消。');
    }
    // 切页/导航后重新应用批量标记高亮(跨页粘住:亮出新页面上的那批标记)
    if (markedColors.size) {
        void applyBatchHighlights();
    }
});

// 接收来自录制 preload 的步骤
// 注:dom-ready / ipc-message / did-navigate 为 webview 专有事件,DOM 类型未涵盖,故用 any。
webview.addEventListener('ipc-message', (e: any) => {
    if (e.channel === 'macro-step') {
        const step = e.args[0] as Step;
        const context = e.args[1]; // preload 第 2 参:元素 DOM 上下文(离线校正用)
        if (step && typeof step.type === 'string') {
            addStep(step, context);
        }
    } else if (e.channel === 'picker-result') {
        const r = e.args[0] as
            | { selector?: string; fingerprint?: unknown; context?: unknown; cancelled?: boolean }
            | undefined;
        const handler = pendingPick;
        pendingPick = null;
        // 恢复拾取前临时挂起的录制
        if (recording) {
            armRecorder(true);
        }
        // 退出拾取 UI(覆盖「成功点选」与「ESC-in-webview 取消」两条退出路径)
        exitPickingUI();
        if (!r || r.cancelled) {
            logLocal('已取消元素拾取。');
            return;
        }
        if (!r.selector) {
            logLocal('未能为所选元素生成选择器,请重试。', 'error');
            return;
        }
        // 把选择器 + DOM 上下文交给本次拾取的发起方(用途由回调决定)
        if (handler) {
            handler(r.selector, r.fingerprint, r.context);
        }
    }
});

webview.addEventListener('did-navigate', (e: any) => {
    if (e.url) {
        addressInput.value = e.url;
    }
});

// 主窗口级 ESC:焦点在主窗口(工具栏/侧栏等)时按 ESC 也能退出拾取模式。
// 焦点在 webview(guest)内时 ESC 由 preload 处理(不冒泡到此),两路互斥、无重复。
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pendingPick) {
        e.preventDefault();
        cancelPick();
    }
});

// 录制步骤面板撤销/重做:Ctrl+Z 撤销、Ctrl+Shift+Z 或 Ctrl+Y 重做。
// 焦点在可编辑控件(地址栏/宏名/需求框/JSON 框/内联对话框输入)时放行给浏览器原生文本撤销,不误伤。
// <webview> guest 内的按键不冒泡到宿主 document,故在浏览器里操作不会误触步骤撤销。
document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey)) {
        return;
    }
    const k = e.key.toLowerCase();
    if (k !== 'z' && k !== 'y') {
        return;
    }
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
        return;
    }
    if (k === 'y' || (k === 'z' && e.shiftKey)) {
        e.preventDefault();
        redoSteps();
    } else if (k === 'z') {
        e.preventDefault();
        undoSteps();
    }
});

// 横幅上的显式取消入口(ESC 之外再兜一层)
pickCancelBtn.addEventListener('click', () => cancelPick());

// ===== 左右宽度拖动 =====
const SIDEBAR_WIDTH_KEY = 'macro.sidebarWidth';
const SIDEBAR_MIN = 240; // 右栏最窄
const SIDEBAR_MAX_RATIO = 0.75; // 右栏最宽不超过 .main 宽度的 75%,保证浏览器可见

/** 把右栏宽度写到样式(同时设 flex-basis 与 width,覆盖 CSS 固定值) */
function applySidebarWidth(sidebar: HTMLElement, w: number): void {
    sidebar.style.flex = '0 0 ' + w + 'px';
    sidebar.style.width = w + 'px';
}

/** 初始化分隔条拖动:鼠标按下→移动→松开实时调整右栏宽度,松开后存 localStorage */
function setupMainDivider(): void {
    const divider = document.getElementById('main-divider');
    const main = document.querySelector<HTMLElement>('.main');
    const sidebar = document.querySelector<HTMLElement>('.sidebar');
    if (!divider || !main || !sidebar) return;

    // 启动时恢复上次宽度(合法才应用)
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(saved) && saved >= SIDEBAR_MIN) {
        const max = main.getBoundingClientRect().width * SIDEBAR_MAX_RATIO;
        applySidebarWidth(sidebar, Math.min(saved, max || saved));
    }

    const onMove = (e: MouseEvent): void => {
        const rect = main.getBoundingClientRect();
        const max = rect.width * SIDEBAR_MAX_RATIO;
        let w = rect.right - e.clientX;
        w = Math.max(SIDEBAR_MIN, Math.min(w, max));
        applySidebarWidth(sidebar, w);
    };
    const onUp = (): void => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        main.classList.remove('resizing');
        divider.classList.remove('dragging');
        // 保存当前实际宽度
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(sidebar.getBoundingClientRect().width)));
    };
    divider.addEventListener('mousedown', (e) => {
        e.preventDefault();
        main.classList.add('resizing');
        divider.classList.add('dragging');
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    });
}

const LOG_HEIGHT_KEY = 'macro.logHeight';
const LOG_MIN = 90; // 日志区最矮
const LOG_MAX_RATIO = 0.6; // 日志区最高不超过整窗高度的 60%,保证上方可见

/** 把日志区高度写到样式(同时设 flex-basis 与 height,覆盖 CSS 固定值) */
function applyLogHeight(logwrap: HTMLElement, h: number): void {
    logwrap.style.flex = '0 0 ' + h + 'px';
    logwrap.style.height = h + 'px';
}

/** 初始化上下分隔条拖动:实时调整日志区高度(向上拖变高),松开后存 localStorage */
function setupLogDivider(): void {
    const divider = document.getElementById('log-divider');
    const app = document.querySelector<HTMLElement>('.app');
    const main = document.querySelector<HTMLElement>('.main');
    const logwrap = document.querySelector<HTMLElement>('.logwrap');
    if (!divider || !app || !main || !logwrap) return;

    const maxHeight = (): number => app.getBoundingClientRect().height * LOG_MAX_RATIO;

    // 启动时恢复上次高度(合法才应用)
    const saved = Number(localStorage.getItem(LOG_HEIGHT_KEY));
    if (Number.isFinite(saved) && saved >= LOG_MIN) {
        applyLogHeight(logwrap, Math.min(saved, maxHeight() || saved));
    }

    const onMove = (e: MouseEvent): void => {
        // 日志区在底部,鼠标越往上(clientY 越小)日志区越高
        let h = app.getBoundingClientRect().bottom - e.clientY;
        h = Math.max(LOG_MIN, Math.min(h, maxHeight()));
        applyLogHeight(logwrap, h);
    };
    const onUp = (): void => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        main.classList.remove('resizing'); // 复用同一规则遮住 webview 防吞事件
        divider.classList.remove('dragging');
        localStorage.setItem(LOG_HEIGHT_KEY, String(Math.round(logwrap.getBoundingClientRect().height)));
    };
    divider.addEventListener('mousedown', (e) => {
        e.preventDefault();
        main.classList.add('resizing');
        divider.classList.add('dragging');
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    });
}

// ===== 单板块全占(专注)模式 =====
// 点某板块标题的 ⛶ → 该板块占满侧栏,其余收成顶部一排缩小图标(figure-rail)。
// 纯 CSS class 切换 + 注入装饰性 DOM(图标条 + 标题按钮),不碰 steps 数据 / 折叠 / 高级模式功能。
const FOCUS_KEY = 'macro.focusPanel';

interface FocusPanelDef {
    id: string;
    icon: string;
    label: string;
}

// 中央映射(单一事实来源):顺序 = 图标条从左到右 = 侧栏 DOM 顺序。
// panel id → title id 用 replace('-panel','-title') 派生(命名规律严格)。
const FOCUS_PANELS: FocusPanelDef[] = [
    { id: 'extract-panel', icon: '📋', label: '采集内容配置' },
    { id: 'ai-panel', icon: '🤖', label: 'AI 配置' },
    { id: 'plugin-panel', icon: '🧩', label: '附加处理' },
    { id: 'tool-panel', icon: '🧰', label: '独立工具' },
    { id: 'config-panel', icon: '⚙️', label: '配置中心' },
    { id: 'watch-panel', icon: '👁', label: '旁路监听' },
    { id: 'browser-panel', icon: '🔐', label: '登录状态复用' },
    { id: 'macro-lib-panel', icon: '📚', label: '宏库' },
    { id: 'steps-panel', icon: '🎬', label: '已录制的操作' },
];

// 与 CSS `.sidebar:not(.advanced) > #...` 名单一致:基础视图下隐藏的高级面板。
// (若将来改动那条 CSS 名单,这里同步)
const ADVANCED_ONLY = new Set(['extract-panel', 'ai-panel', 'plugin-panel', 'browser-panel']);

let focusedPanelId: string | null = null;
let focusRail: HTMLElement | null = null;

/**
 * 该板块当前是否可全占。基础视图下 4 个高级面板不可全占。
 * 用 .advanced class 判定而非 getComputedStyle —— 因为 focus-mode 下所有板块都 display:none,
 * getComputedStyle 会误判,切换目标时无法正确识别可见性。
 */
function isPanelAvailable(id: string): boolean {
    const sidebar = document.querySelector('.sidebar');
    const advanced = sidebar?.classList.contains('advanced') ?? false;
    return advanced || !ADVANCED_ONLY.has(id);
}

/** 刷新图标条:按可见性显隐每个图标(基础模式隐藏高级图标),高亮当前全占板块 */
function refreshRail(): void {
    if (!focusRail) return;
    focusRail.querySelectorAll<HTMLButtonElement>('[data-panel]').forEach((btn) => {
        const id = btn.dataset.panel || '';
        btn.style.display = isPanelAvailable(id) ? '' : 'none';
        btn.classList.toggle('active', id === focusedPanelId);
    });
}

/** 进入 / 切换 / 退出全占(id 为空或不可用 → 退出回正常堆叠视图) */
function applyFocus(id: string | null): void {
    const sidebar = document.querySelector<HTMLElement>('.sidebar');
    if (!sidebar) return;

    if (!id || !isPanelAvailable(id)) {
        focusedPanelId = null;
        sidebar.classList.remove('focus-mode');
        FOCUS_PANELS.forEach((p) => byId(p.id).classList.remove('panel-focused'));
        try {
            localStorage.removeItem(FOCUS_KEY);
        } catch {
            /* 忽略存储失败 */
        }
        refreshRail();
        return;
    }

    focusedPanelId = id;
    sidebar.classList.add('focus-mode');
    FOCUS_PANELS.forEach((p) => {
        const panel = byId<HTMLElement>(p.id);
        const on = p.id === id;
        panel.classList.toggle('panel-focused', on);
        if (on) panel.classList.remove('collapsed'); // 全占时强制展开被选面板(否则 body 被折叠规则隐藏)
    });
    try {
        localStorage.setItem(FOCUS_KEY, id);
    } catch {
        /* 忽略存储失败 */
    }
    refreshRail();
}

/** 初始化专注模式:注入标题 ⛶ 按钮 + 顶部图标条 + 高级联动 + 持久化恢复 */
function setupFocusMode(): void {
    const sidebar = document.querySelector<HTMLElement>('.sidebar');
    if (!sidebar) return;

    // 1) 给每个 panel-title 注入 ⛶ 全占按钮(不改 HTML)
    FOCUS_PANELS.forEach((p) => {
        const title = document.getElementById(p.id.replace('-panel', '-title'));
        if (!title) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'focus-btn';
        btn.textContent = '⛶';
        btn.title = `全占(专注):${p.label}`;
        btn.addEventListener('click', (e) => {
            e.stopPropagation(); // 不触发标题上既有的折叠 toggle
            applyFocus(p.id === focusedPanelId ? null : p.id); // toggle:已全占则退出
        });
        title.appendChild(btn);
    });

    // 2) 构建顶部图标条,插为 .sidebar 第一个子元素(sticky 吸顶)
    focusRail = document.createElement('div');
    focusRail.className = 'focus-rail';
    FOCUS_PANELS.forEach((p) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'rail-icon';
        b.dataset.panel = p.id;
        b.textContent = p.icon;
        b.title = p.label;
        b.addEventListener('click', () => applyFocus(p.id));
        focusRail!.appendChild(b);
    });
    const exit = document.createElement('button');
    exit.type = 'button';
    exit.className = 'rail-exit';
    exit.textContent = '✕';
    exit.title = '退出专注模式';
    exit.addEventListener('click', () => applyFocus(null));
    focusRail.appendChild(exit);
    sidebar.insertBefore(focusRail, sidebar.firstChild);

    // 3) 与高级模式联动:切换后若全占面板变不可见则自动退出;否则刷新图标条
    //    (本监听须晚于 setupAdvancedMode 注册,才能读到已更新的 .advanced class)
    const advToggle = document.getElementById('advanced-mode');
    advToggle?.addEventListener('change', () => {
        if (focusedPanelId && !isPanelAvailable(focusedPanelId)) applyFocus(null);
        else refreshRail();
    });

    // 4) 持久化恢复:此刻尚未加 focus-mode,getComputedStyle 反映真实可见性
    let saved: string | null = null;
    try {
        saved = localStorage.getItem(FOCUS_KEY);
    } catch {
        /* localStorage 不可用 */
    }
    if (saved && FOCUS_PANELS.some((p) => p.id === saved)) {
        const panel = document.getElementById(saved);
        if (panel && getComputedStyle(panel).display !== 'none') {
            applyFocus(saved);
            return;
        }
        try {
            localStorage.removeItem(FOCUS_KEY);
        } catch {
            /* 忽略 */
        }
    }
    refreshRail();
}

// ===== 主页简化:高级模式开关 + 「更多」下拉 =====
const ADV_MODE_KEY = 'macro.advancedMode';

/**
 * 高级模式开关:默认关闭,此时隐藏高级面板(提取规则 JSON / 插件 / 登录状态复用),
 * 普通用户只看到核心采集流。仅切换 .sidebar 的 .advanced class(纯 CSS 显隐,
 * 不删节点、不动任何功能),状态记 localStorage 跨会话保留。
 */
function setupAdvancedMode(): void {
    const sidebar = document.querySelector<HTMLElement>('.sidebar');
    const toggle = document.getElementById('advanced-mode') as HTMLInputElement | null;
    if (!sidebar || !toggle) return;
    const on = localStorage.getItem(ADV_MODE_KEY) === '1';
    toggle.checked = on;
    sidebar.classList.toggle('advanced', on);
    toggle.addEventListener('change', () => {
        sidebar.classList.toggle('advanced', toggle.checked);
        localStorage.setItem(ADV_MODE_KEY, toggle.checked ? '1' : '0');
    });
}

// 工具栏动作按钮:顺序即优先级;超过「显示数量」且排在后面的自动收进「更多」下拉。
// 改顺序 / 显示数量只改这两个常量即可,溢出规则自动生效。
const TOOLBAR_ACTIONS = ['start', 'stop', 'run', 'stop-run', 'save', 'load', 'ai-fix-all', 'export'];
const MAX_VISIBLE_ACTIONS = 6;

/**
 * 工具栏「更多」下拉:①按规则把超出显示数量的靠后按钮移进下拉(自动溢出),
 * 无溢出则隐藏「更多」;②开合与「点外部收起」。按钮事件均按 id 绑定,移动 DOM 不受影响。
 */
function setupMoreMenu(): void {
    const wrap = document.querySelector<HTMLElement>('.more-wrap');
    const btn = document.getElementById('more-btn');
    const menu = document.getElementById('more-menu');
    if (!wrap || !btn || !menu) return;

    // 溢出:下标 ≥ 显示数量的按钮依次移入「更多」(保持顺序);移动后 .more-wrap 自然落到最后一个可见按钮之后
    const overflow = TOOLBAR_ACTIONS.slice(MAX_VISIBLE_ACTIONS);
    for (const id of overflow) {
        const el = document.getElementById(id);
        if (el) menu.appendChild(el);
    }
    wrap.style.display = menu.childElementCount > 0 ? '' : 'none';

    btn.addEventListener('click', (e) => {
        e.stopPropagation(); // 防冒泡到 document 立即被下面的关闭逻辑收起
        menu.classList.toggle('open');
    });
    menu.addEventListener('click', () => menu.classList.remove('open')); // 选完即收起
    document.addEventListener('click', (e) => {
        if (!menu.contains(e.target as Node) && e.target !== btn) {
            menu.classList.remove('open');
        }
    });
}

// ===== 初始化 =====
/** 隐藏启动加载遮罩(淡出后移除,失败也不影响界面) */
function hideBootOverlay(): void {
    const overlay = document.getElementById('boot-overlay');
    if (!overlay) return;
    overlay.classList.add('hidden');
    // 等淡出过渡结束后彻底移除,避免残留遮罩拦截点击
    setTimeout(() => overlay.remove(), 300);
}

async function init(): Promise<void> {
    extractInput.value = DEFAULT_EXTRACT;
    refreshAiModeOptions();
    addressInput.value = 'https://books.toscrape.com/';
    setRecordingUI(false);
    setupMainDivider();
    setupLogDivider();
    setupAdvancedMode();
    setupMoreMenu();
    setupWatchPanel();
    setupFocusMode(); // 须在 setupAdvancedMode 之后:其高级联动监听要读到已更新的 .advanced class
    window.electronAPI.onLog((msg) => appendLog(msg.message, msg.level, msg.time));
    window.electronAPI.onMacroPaused((info) => showPauseModal(info));
    window.electronAPI.onMacroRunStarted(({ runId }) => {
        activeRunId = runId; // 记录本次运行 runId,供「停止回放」按钮回传
    });
    // 被拦截请求(blocks mode:'hold')的挂起/清空推送
    window.electronAPI.onRequestHeld((info) => onRequestHeld(info));
    window.electronAPI.onRequestHoldsCleared(() => clearHeldRequests());
    // 等关键配置加载完成再隐藏遮罩;任一失败也继续(保证遮罩一定会消失)
    await loadBrowserProviders();
    await Promise.allSettled([loadAiProfiles(), loadBrowserConfig(), loadPlugins(), renderMacroLibrary(), loadConfigFiles()]);
    logLocal('就绪。输入网址后点击「打开网页」,再「开始录制」。');
    hideBootOverlay();
}

void init();
