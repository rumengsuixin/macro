// 旁路监听任务表存储:`watch-tasks.json` 的读写与归一。
//
// 为什么任务要落盘,而不是只活在面板的 localStorage 里:监听是**长跑**任务,
// 用户配好三五个盯着的页面之后,程序重启不该让他从头再填一遍。
// 同理,面板上那个「一键全部启动」也只有在任务表持久化之后才成立。
//
// 沿用 json-config 的通用套路:首次不存在时写一份带注释性 name 的空模板、逐字段归一、坏 JSON 回退空表。
// 归一的原则和项目里其它配置一致 —— **脏值不抛错,只收敛到安全的一侧**:
// 监听是在用户正在用的浏览器里跑的,一份手改坏的配置不该让整个面板起不来。
import path from 'node:path';
import { loadJsonConfig, saveJsonConfig } from '../core/json-config';
import { sanitizeFilename } from '../core/template-util';
import type { ExtractConfig } from '../core/macro-types';
import type { WatchRefreshMode } from '../core/watch-task';

/** 一个监听任务的持久化形态(与 UI 表单一一对应,不含运行期状态) */
export interface WatchTaskConfig {
    /** 任务 id:唯一,同时用作窗口池槽位键与输出目录名 */
    id: string;
    /** 人看的名字。空则 UI 退回显示 id */
    name: string;
    /** 被监听页地址 */
    url: string;
    /** 轮询间隔(秒)。存秒不存毫秒 —— 这是给人读的配置文件 */
    intervalSec: number;
    /** 每轮采集前如何刷新 */
    refresh: WatchRefreshMode;
    /** 两轮之间允不允许把窗口收走 */
    allowRecycle: boolean;
    /** 行键字段名,留空 = 只认得出增删 */
    rowKey: string;
    /** 下载捕获通配,留空 = 不碰下载 */
    downloadPattern: string;
    /** 采集规则 */
    extract: ExtractConfig | null;
    /** 接入哪台浏览器 */
    provider: string;
    /** AdsPower 环境编号(provider = manual 时不用) */
    profileId: string;
    /** 调试端点(provider = manual 时用) */
    endpoint: string;
    /** 「一键全部启动」时是否包含它。单独点启动不看这一项 */
    enabled: boolean;
}

export interface WatchTasksConfig {
    tasks: WatchTaskConfig[];
}

const VALID_REFRESH: readonly WatchRefreshMode[] = ['reload', 'none'];
/** 只认这两种接入方式:旁路监听必须是**接管型**,不能替用户启动浏览器 */
const VALID_PROVIDER = ['adspower-attach', 'manual'];

function str(v: unknown, fallback = ''): string {
    return typeof v === 'string' ? v : fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
    return typeof v === 'boolean' ? v : fallback;
}

/**
 * 任务 id 消毒:它会被当成目录名用(`watch/<id>/`),所以必须是**单层**名字。
 * sanitizeFilename 已把两种路径分隔符都换成下划线,故 path.join 逃不出 watch/。
 * 消毒后为空(整串都是非法字符)时给一个可辨认的兜底,而不是让它落到 watch/ 根上。
 */
export function safeTaskDirName(id: string): string {
    const s = sanitizeFilename(str(id).trim()).replace(/^\.+/, '').trim();
    return s || '未命名任务';
}

/** 任务的输出目录:`<watchDir>/<消毒后的任务 id>/` */
export function taskOutDir(watchDir: string, id: string): string {
    return path.join(watchDir, safeTaskDirName(id));
}

function normalizeTask(raw: unknown, index: number): WatchTaskConfig | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const r = raw as Record<string, unknown>;
    // id 是这条记录的身份。缺了就按序号补一个,而不是丢掉整条 ——
    // 用户手写配置时最容易漏的就是它,丢掉会让他以为「保存没生效」。
    const id = str(r.id).trim() || 'task-' + (index + 1);
    const provider = VALID_PROVIDER.includes(str(r.provider)) ? str(r.provider) : 'adspower-attach';
    const refreshRaw = str(r.refresh, 'reload');
    const refresh = (VALID_REFRESH as readonly string[]).includes(refreshRaw)
        ? (refreshRaw as WatchRefreshMode)
        : 'reload';
    const intervalRaw = typeof r.intervalSec === 'number' ? r.intervalSec : Number(r.intervalSec);
    const intervalSec =
        Number.isFinite(intervalRaw) && intervalRaw >= 1 ? Math.floor(intervalRaw) : 60;
    // 采集规则只做「是不是个对象」这一层校验:字段级校验属于 extractor 的职责,
    // 在这里重做一遍会有两套判据,迟早不一致。
    const extract =
        r.extract && typeof r.extract === 'object' && !Array.isArray(r.extract)
            ? (r.extract as ExtractConfig)
            : null;
    return {
        id,
        name: str(r.name).trim(),
        url: str(r.url).trim(),
        intervalSec,
        refresh,
        // 每轮刷新的任务回收零损失,程序自己就能定;不刷新的任务缺省落在**不回收**这一侧
        // (页面状态能不能只凭 URL 重建,只有本人知道,猜错就是静默丢数据)。
        allowRecycle: refresh === 'reload' ? true : bool(r.allowRecycle, false),
        rowKey: str(r.rowKey).trim(),
        downloadPattern: str(r.downloadPattern).trim(),
        extract,
        provider,
        profileId: str(r.profileId).trim(),
        endpoint: str(r.endpoint).trim(),
        enabled: bool(r.enabled, true),
    };
}

/** 归一整张任务表:丢掉不是对象的条目、**按 id 去重**(后来者胜) */
export function normalizeWatchTasks(raw: unknown): WatchTasksConfig {
    const list = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).tasks : null;
    const arr = Array.isArray(list) ? list : [];
    const byId = new Map<string, WatchTaskConfig>();
    arr.forEach((item, i) => {
        const t = normalizeTask(item, i);
        if (t) {
            // id 撞车时后来者胜:两条同 id 的任务会抢同一个输出目录和同一个窗口池槽位,
            // 留着两条只会让「启动了却看不到第二个」这种事发生得莫名其妙。
            byId.set(t.id, t);
        }
    });
    return { tasks: [...byId.values()] };
}

/** 首次生成的模板:一张空表 + 一条说明。不预置示例任务 —— 那会在用户浏览器里跑起来 */
function buildTemplate(): WatchTasksConfig {
    return { tasks: [] };
}

/** 读任务表。文件不存在时写一份空模板;坏 JSON 回退空表(不阻断面板) */
export function loadWatchTasks(filePath: string): WatchTasksConfig {
    return loadJsonConfig<WatchTasksConfig>({
        filePath,
        buildTemplate,
        normalize: normalizeWatchTasks,
        fallback: { tasks: [] },
    });
}

/** 写任务表(4 空格缩进,与项目其它配置一致) */
export function saveWatchTasks(filePath: string, cfg: WatchTasksConfig): void {
    saveJsonConfig(filePath, normalizeWatchTasks(cfg));
}

/** 新增或覆盖一条任务,返回写回后的整表 */
export function upsertWatchTask(cfg: WatchTasksConfig, task: WatchTaskConfig): WatchTasksConfig {
    const norm = normalizeWatchTasks({ tasks: [...cfg.tasks, task] });
    // normalizeWatchTasks 的「后来者胜」已经把同 id 的旧条目顶掉了,但顺序会跳到末尾。
    // 用户改一条任务时它在列表里的位置不该乱跳,故这里按原顺序重排。
    const order = new Map(cfg.tasks.map((t, i) => [t.id, i]));
    norm.tasks.sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));
    return norm;
}

/** 删掉一条任务 */
export function removeWatchTask(cfg: WatchTasksConfig, id: string): WatchTasksConfig {
    return { tasks: cfg.tasks.filter((t) => t.id !== id) };
}
