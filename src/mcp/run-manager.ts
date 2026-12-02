// 运行管理:排队、状态、暂停 / 继续、取消、按次收日志、存盘、重启后把残留运行标「已中断」。
// 回放一律走 src/core 的 MacroRunner,这里只做编排。
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MacroRunner } from '../core/macro-runner';
import type { AssertResult, Macro, RunResult, Step } from '../core/macro-types';
import type { McpConfig } from './config';

export type RunStatus = 'queued' | 'running' | 'paused' | 'finished' | 'cancelled' | 'interrupted';
export type Verdict = 'pass' | 'fail' | 'cancelled' | 'interrupted';

const STATUS_TEXT: Record<RunStatus, string> = {
    queued: '排队',
    running: '运行中',
    paused: '已暂停',
    finished: '已结束',
    cancelled: '已取消',
    interrupted: '已中断',
};
const VERDICT_TEXT: Record<Verdict, string> = {
    pass: '通过',
    fail: '失败',
    cancelled: '取消',
    interrupted: '中断',
};
const TERMINAL: RunStatus[] = ['finished', 'cancelled', 'interrupted'];
const LOG_TAIL = 200;

export function isTerminal(s: RunStatus): boolean {
    return TERMINAL.includes(s);
}

export interface RunOptions {
    macro: Macro;
    macroFile?: string;
    label?: string;
    headless?: boolean;
    actionTimeoutMs: number;
    pauseMode: 'handoff' | 'fail';
}

/** 存盘 / 对外的状态快照 */
export interface StatusView {
    runId: string;
    label: string | null;
    status: RunStatus;
    statusText: string;
    macroName: string;
    macroFile: string | null;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    elapsedMs: number;
    step: { index: number; total: number; type: string; description: string } | null;
    asserts: { passed: number; failed: number };
    pause?: { step: number; reason: string | null; timeoutMs: number | null; pausedMs: number };
    queuePosition?: number;
    waitingFor?: string[];
    verdict?: Verdict;
    verdictText?: string;
}

export interface ResultView {
    runId: string;
    label: string | null;
    macroName: string;
    macroFile: string | null;
    verdict: Verdict;
    verdictText: string;
    startedAt: string | null;
    finishedAt: string | null;
    durationMs: number;
    error: {
        step: number | null;
        type: string;
        selector?: string;
        url?: string;
        message: string;
        screenshot?: string;
    } | null;
    summary: { total: number; passed: number; failed: number };
    assertions: Array<{
        step: number | null;
        name: string | null;
        check: string;
        passed: boolean;
        expected: string;
        actual: string;
        session: string;
        url?: string;
        screenshot?: string;
        message: string;
    }>;
    rowCount?: number;
    rowsFile?: string;
    downloads?: string[];
    logTail: string[];
    logFile: string;
    resultFile: string;
}

interface RunRecord {
    runId: string;
    label: string | null;
    status: RunStatus;
    opts: RunOptions;
    dir: string;
    createdAt: number;
    startedAt: number | null;
    finishedAt: number | null;
    step: StatusView['step'];
    passed: number;
    failed: number;
    pause: { step: number; reason: string | null; timeoutMs: number | null; since: number } | null;
    pauseCtl: { resolve: () => void; reject: (e: Error) => void } | null;
    runner: MacroRunner | null;
    logTail: string[];
    logStream: fs.WriteStream | null;
    verdict?: Verdict;
    /** 服务退出导致的结束:结论记为中断而不是取消 */
    shuttingDown: boolean;
    done: Promise<void>;
    markDone: () => void;
}

function newRunId(): string {
    const d = new Date();
    const p = (n: number): string => String(n).padStart(2, '0');
    return (
        `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
        `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-` +
        crypto.randomBytes(2).toString('hex')
    );
}

function iso(ms: number | null): string | null {
    return ms === null ? null : new Date(ms).toISOString();
}

/** 原子写 JSON:先写临时文件再改名,读者不会读到半截 */
function writeJson(file: string, data: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
    try {
        fs.renameSync(tmp, file);
    } catch {
        fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
        fs.rmSync(tmp, { force: true });
    }
}

function readJson<T>(file: string): T | null {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
    } catch {
        return null;
    }
}

export class RunManager {
    private readonly runs = new Map<string, RunRecord>();
    private readonly queue: string[] = [];
    private readonly events = new EventEmitter();
    private readonly als = new AsyncLocalStorage<string>();
    private readonly runsDir: string;
    private closing = false;

    constructor(private readonly cfg: McpConfig) {
        this.runsDir = path.join(cfg.outputDir, 'runs');
        this.events.setMaxListeners(0);
    }

    /** 启动时调用:把上次进程残留的未结束运行标为「已中断」 */
    recoverInterrupted(): number {
        let n = 0;
        let names: string[] = [];
        try {
            names = fs.readdirSync(this.runsDir);
        } catch {
            return 0;
        }
        for (const name of names) {
            const dir = path.join(this.runsDir, name);
            const st = readJson<StatusView>(path.join(dir, 'status.json'));
            if (!st || isTerminal(st.status)) {
                continue;
            }
            const now = Date.now();
            const view: StatusView = {
                ...st,
                status: 'interrupted',
                statusText: STATUS_TEXT.interrupted,
                verdict: 'interrupted',
                verdictText: VERDICT_TEXT.interrupted,
                finishedAt: new Date(now).toISOString(),
            };
            delete view.pause;
            delete view.queuePosition;
            delete view.waitingFor;
            writeJson(path.join(dir, 'status.json'), view);
            const resultFile = path.join(dir, 'result.json');
            if (!fs.existsSync(resultFile)) {
                writeJson(resultFile, this.interruptedResult(view, dir));
            }
            n += 1;
        }
        return n;
    }

    private interruptedResult(st: StatusView, dir: string): ResultView {
        const logFile = path.join(dir, 'run.log');
        let tail: string[] = [];
        try {
            tail = fs.readFileSync(logFile, 'utf-8').split(/\r?\n/).filter((l) => l !== '').slice(-LOG_TAIL);
        } catch {
            tail = [];
        }
        const started = st.startedAt ? Date.parse(st.startedAt) : NaN;
        const finished = st.finishedAt ? Date.parse(st.finishedAt) : Date.now();
        return {
            runId: st.runId,
            label: st.label,
            macroName: st.macroName,
            macroFile: st.macroFile,
            verdict: 'interrupted',
            verdictText: VERDICT_TEXT.interrupted,
            startedAt: st.startedAt,
            finishedAt: st.finishedAt,
            durationMs: Number.isNaN(started) ? 0 : finished - started,
            error: {
                step: st.step?.index ?? null,
                type: st.step?.type ?? '',
                message: 'MCP 服务进程退出,这次运行没跑完就被中断了。',
            },
            summary: { total: st.asserts.passed + st.asserts.failed, ...st.asserts },
            assertions: [],
            logTail: tail,
            logFile,
            resultFile: path.join(dir, 'result.json'),
        };
    }

    /** 日志监听:按 AsyncLocalStorage 里的 runId 分到对应运行;取不到且只有一个在跑时归给它 */
    onLog(line: string): void {
        let id = this.als.getStore();
        if (!id) {
            const active = [...this.runs.values()].filter((r) => r.status === 'running' || r.status === 'paused');
            if (active.length === 1) {
                id = active[0].runId;
            }
        }
        const rec = id ? this.runs.get(id) : undefined;
        if (!rec || isTerminal(rec.status)) {
            return;
        }
        rec.logTail.push(line);
        if (rec.logTail.length > LOG_TAIL) {
            rec.logTail.splice(0, rec.logTail.length - LOG_TAIL);
        }
        rec.logStream?.write(line + '\n');
    }

    /** 新建一次运行并排队;立即返回 */
    create(opts: RunOptions): StatusView {
        if (this.closing) {
            throw new Error('MCP 服务正在退出,不再接受新的运行。');
        }
        const runId = newRunId();
        const dir = path.join(this.runsDir, runId);
        fs.mkdirSync(dir, { recursive: true });
        let markDone: () => void = () => undefined;
        const done = new Promise<void>((r) => {
            markDone = r;
        });
        const rec: RunRecord = {
            runId,
            label: opts.label ?? null,
            status: 'queued',
            opts,
            dir,
            createdAt: Date.now(),
            startedAt: null,
            finishedAt: null,
            step: null,
            passed: 0,
            failed: 0,
            pause: null,
            pauseCtl: null,
            runner: null,
            logTail: [],
            logStream: null,
            shuttingDown: false,
            done,
            markDone,
        };
        this.runs.set(runId, rec);
        this.queue.push(runId);
        this.persist(rec);
        this.pump();
        return this.status(runId);
    }

    private activeCount(): number {
        return [...this.runs.values()].filter((r) => r.status === 'running' || r.status === 'paused').length;
    }

    private pump(): void {
        while (!this.closing && this.queue.length > 0 && this.activeCount() < this.cfg.maxConcurrent) {
            const id = this.queue.shift() as string;
            const rec = this.runs.get(id);
            if (rec && rec.status === 'queued') {
                this.start(rec);
            }
        }
        // 排队位次变了:重写排队中运行的状态文件
        for (const id of this.queue) {
            const rec = this.runs.get(id);
            if (rec) {
                this.persist(rec);
            }
        }
    }

    private setStatus(rec: RunRecord, s: RunStatus): void {
        rec.status = s;
        this.persist(rec);
        this.events.emit('change', rec.runId);
    }

    private persist(rec: RunRecord): void {
        try {
            writeJson(path.join(rec.dir, 'status.json'), this.view(rec));
        } catch (e) {
            console.error(`[MCP] 写运行状态文件失败(${rec.runId}):${(e as Error).message}`);
        }
    }

    private start(rec: RunRecord): void {
        const o = rec.opts;
        rec.startedAt = Date.now();
        rec.logStream = fs.createWriteStream(path.join(rec.dir, 'run.log'), { flags: 'a' });
        const runner = new MacroRunner(
            path.join(rec.dir, 'errors'),
            o.actionTimeoutMs,
            (info) => this.onPause(rec, info),
            {
                preferSystemChrome: this.cfg.browser === 'chrome',
                headless: o.headless ?? this.cfg.headless,
            },
            path.join(rec.dir, 'downloads'),
            path.join(rec.dir, 'timelines'),
            path.join(rec.dir, 'dumps')
        );
        runner.setObserver({
            onStepStart: (i: number, total: number, step: Step, description: string) => {
                rec.step = { index: i + 1, total, type: step.type, description };
                if (rec.status === 'paused') {
                    rec.pause = null;
                    rec.pauseCtl = null;
                    this.setStatus(rec, 'running');
                } else {
                    this.persist(rec);
                }
            },
            onAssert: (r: AssertResult) => {
                if (r.passed) {
                    rec.passed += 1;
                } else {
                    rec.failed += 1;
                }
                this.persist(rec);
            },
        });
        rec.runner = runner;
        this.setStatus(rec, 'running');
        void this.als.run(rec.runId, async () => {
            let result: RunResult;
            try {
                result = await runner.run(o.macro);
            } catch (e) {
                result = {
                    ok: false,
                    verdict: 'fail',
                    error: { stepIndex: -1, stepType: 'goto', message: `引擎异常:${(e as Error).message}` },
                };
            }
            this.finish(rec, result);
        });
    }

    private onPause(rec: RunRecord, info: { stepIndex: number; reason?: string; timeout?: number }): Promise<void> {
        if (rec.opts.pauseMode === 'fail') {
            return Promise.reject(
                new Error(
                    `无人值守模式(pauseMode=fail)不允许人工介入暂停${info.reason ? ':' + info.reason : ''}`
                )
            );
        }
        return new Promise<void>((resolve, reject) => {
            rec.pause = {
                step: info.stepIndex + 1,
                reason: info.reason ?? null,
                timeoutMs: info.timeout && info.timeout > 0 ? info.timeout : null,
                since: Date.now(),
            };
            rec.pauseCtl = { resolve, reject };
            this.setStatus(rec, 'paused');
        });
    }

    private finish(rec: RunRecord, result: RunResult): void {
        if (isTerminal(rec.status)) {
            return; // 退出时已强制收尾过,引擎迟到的结果不再覆盖
        }
        rec.finishedAt = Date.now();
        rec.pause = null;
        rec.pauseCtl = null;
        let verdict: Verdict;
        if (rec.shuttingDown) {
            verdict = 'interrupted';
        } else if (result.cancelled) {
            verdict = 'cancelled';
        } else {
            verdict = result.verdict ?? (result.ok ? 'pass' : 'fail');
        }
        rec.verdict = verdict;
        const assertions = result.assertions ?? [];
        rec.passed = assertions.filter((a) => a.passed).length;
        rec.failed = assertions.length - rec.passed;

        let rowsFile: string | undefined;
        if (result.rows) {
            rowsFile = path.join(rec.dir, 'rows.json');
            try {
                writeJson(rowsFile, result.rows);
            } catch {
                rowsFile = undefined;
            }
        }
        const e = result.error;
        const resultFile = path.join(rec.dir, 'result.json');
        const view: ResultView = {
            runId: rec.runId,
            label: rec.label,
            macroName: rec.opts.macro.name,
            macroFile: rec.opts.macroFile ?? null,
            verdict,
            verdictText: VERDICT_TEXT[verdict],
            startedAt: iso(rec.startedAt),
            finishedAt: iso(rec.finishedAt),
            durationMs: rec.startedAt ? rec.finishedAt - rec.startedAt : 0,
            error: e
                ? {
                      step: e.stepIndex >= 0 ? e.stepIndex + 1 : null,
                      type: e.stepType,
                      selector: e.selector,
                      url: e.url,
                      message: e.message,
                      screenshot: e.screenshot,
                  }
                : verdict === 'interrupted'
                  ? { step: rec.step?.index ?? null, type: rec.step?.type ?? '', message: 'MCP 服务进程退出,这次运行被中断。' }
                  : null,
            summary: { total: assertions.length, passed: rec.passed, failed: rec.failed },
            assertions: assertions.map((a) => ({
                step: a.stepIndex >= 0 ? a.stepIndex + 1 : null,
                name: a.name ?? null,
                check: a.check,
                passed: a.passed,
                expected: a.expected,
                actual: a.actual,
                session: a.session,
                url: a.url,
                screenshot: a.screenshot,
                message: a.message,
            })),
            rowCount: result.rows ? result.rows.length : undefined,
            rowsFile,
            downloads: result.downloads,
            logTail: [...rec.logTail],
            logFile: path.join(rec.dir, 'run.log'),
            resultFile,
        };
        try {
            writeJson(resultFile, view);
        } catch (err) {
            console.error(`[MCP] 写结果文件失败(${rec.runId}):${(err as Error).message}`);
        }
        rec.logStream?.end();
        rec.logStream = null;
        rec.runner = null;
        const status: RunStatus =
            verdict === 'cancelled' ? 'cancelled' : verdict === 'interrupted' ? 'interrupted' : 'finished';
        this.setStatus(rec, status);
        rec.markDone();
        this.pump();
    }

    private get(runId: string): RunRecord {
        const rec = this.runs.get(runId);
        if (!rec) {
            throw new Error(`runId「${runId}」不存在(本次服务进程里没有这次运行;重启前的运行只能用 macro_result / macro_runs 查)。`);
        }
        return rec;
    }

    private view(rec: RunRecord): StatusView {
        const now = Date.now();
        const v: StatusView = {
            runId: rec.runId,
            label: rec.label,
            status: rec.status,
            statusText: STATUS_TEXT[rec.status],
            macroName: rec.opts.macro.name,
            macroFile: rec.opts.macroFile ?? null,
            createdAt: new Date(rec.createdAt).toISOString(),
            startedAt: iso(rec.startedAt),
            finishedAt: iso(rec.finishedAt),
            elapsedMs: rec.startedAt ? (rec.finishedAt ?? now) - rec.startedAt : 0,
            step: rec.step,
            asserts: { passed: rec.passed, failed: rec.failed },
        };
        if (rec.status === 'paused' && rec.pause) {
            v.pause = {
                step: rec.pause.step,
                reason: rec.pause.reason,
                timeoutMs: rec.pause.timeoutMs,
                pausedMs: now - rec.pause.since,
            };
        }
        if (rec.status === 'queued') {
            v.queuePosition = this.queue.indexOf(rec.runId) + 1;
            v.waitingFor = [...this.runs.values()]
                .filter((r) => r.status === 'running' || r.status === 'paused')
                .map((r) => r.runId);
        }
        if (rec.verdict) {
            v.verdict = rec.verdict;
            v.verdictText = VERDICT_TEXT[rec.verdict];
        }
        return v;
    }

    /** 当前状态:本进程的运行读内存,重启前的运行读盘 */
    status(runId: string): StatusView {
        const rec = this.runs.get(runId);
        if (rec) {
            return this.view(rec);
        }
        const st = this.readDisk<StatusView>(runId, 'status.json');
        if (st) {
            return st;
        }
        throw new Error(`runId「${runId}」不存在。用 macro_runs 看最近的运行。`);
    }

    private readDisk<T>(runId: string, file: string): T | null {
        if (!/^[0-9A-Za-z-]+$/.test(runId)) {
            return null; // 防 runId 里带路径
        }
        return readJson<T>(path.join(this.runsDir, runId, file));
    }

    /** 等到某个状态或超时;返回状态快照 + 是否等到 */
    async wait(runId: string, until: 'paused' | 'finished' | 'any', timeoutMs: number): Promise<StatusView & { reached: boolean }> {
        const reachedNow = (s: RunStatus): boolean | null => {
            if (until === 'finished') {
                return isTerminal(s) ? true : null;
            }
            if (until === 'paused') {
                if (s === 'paused') return true;
                return isTerminal(s) ? false : null; // 已结束就不会再暂停,直接返回
            }
            return s === 'paused' || isTerminal(s) ? true : null;
        };
        const first = this.status(runId);
        const r0 = reachedNow(first.status);
        if (r0 !== null) {
            return { ...first, reached: r0 };
        }
        if (!this.runs.has(runId)) {
            return { ...first, reached: false };
        }
        const startStatus = first.status;
        return new Promise((resolve) => {
            const finishWith = (reached: boolean): void => {
                clearTimeout(timer);
                this.events.off('change', onChange);
                resolve({ ...this.status(runId), reached });
            };
            const onChange = (id: string): void => {
                if (id !== runId) return;
                const s = this.status(runId).status;
                const r = reachedNow(s);
                if (r !== null) {
                    finishWith(r);
                } else if (until === 'any' && s !== startStatus) {
                    finishWith(true);
                }
            };
            const timer = setTimeout(() => finishWith(false), timeoutMs);
            this.events.on('change', onChange);
        });
    }

    resume(runId: string): StatusView {
        const rec = this.get(runId);
        if (rec.status !== 'paused' || !rec.pauseCtl) {
            throw new Error(`这次运行当前是「${STATUS_TEXT[rec.status]}」,不能继续;只有「已暂停」才能继续。`);
        }
        const ctl = rec.pauseCtl;
        rec.pause = null;
        rec.pauseCtl = null;
        this.setStatus(rec, 'running');
        ctl.resolve();
        return this.view(rec);
    }

    /** 取消:排队中直接出队;运行中 / 已暂停让引擎停下并关浏览器,最多等 15 秒拿到最终状态 */
    async cancel(runId: string): Promise<StatusView> {
        const rec = this.get(runId);
        if (isTerminal(rec.status)) {
            throw new Error(`这次运行已经是「${STATUS_TEXT[rec.status]}」,不需要取消。`);
        }
        if (rec.status === 'queued') {
            const i = this.queue.indexOf(runId);
            if (i >= 0) this.queue.splice(i, 1);
            this.finish(rec, { ok: false, cancelled: true, assertions: [] });
            return this.view(rec);
        }
        this.stopRunner(rec);
        await Promise.race([rec.done, new Promise((r) => setTimeout(r, 15000))]);
        return this.view(rec);
    }

    private stopRunner(rec: RunRecord): void {
        rec.runner?.cancel();
        if (rec.pauseCtl) {
            const ctl = rec.pauseCtl;
            rec.pauseCtl = null;
            ctl.reject(new Error('回放已被用户停止。'));
        }
    }

    /** 已结束运行的完整结果(本进程或重启前的都行) */
    result(runId: string): ResultView {
        const rec = this.runs.get(runId);
        if (rec && !isTerminal(rec.status)) {
            throw new Error(`这次运行还是「${STATUS_TEXT[rec.status]}」,没有结果;先用 macro_wait(until=finished)等它结束。`);
        }
        const r = this.readDisk<ResultView>(runId, 'result.json');
        if (!r) {
            if (!rec && !this.readDisk(runId, 'status.json')) {
                throw new Error(`runId「${runId}」不存在。用 macro_runs 看最近的运行。`);
            }
            throw new Error(`runId「${runId}」的结果文件读不到。`);
        }
        return r;
    }

    /** 最近的运行(含重启前存盘的),按创建时间倒序 */
    list(limit: number): Array<Pick<StatusView, 'runId' | 'label' | 'status' | 'statusText' | 'verdict' | 'verdictText' | 'createdAt' | 'startedAt' | 'macroName'>> {
        const all = new Map<string, StatusView>();
        let names: string[] = [];
        try {
            names = fs.readdirSync(this.runsDir);
        } catch {
            names = [];
        }
        for (const n of names) {
            const st = this.readDisk<StatusView>(n, 'status.json');
            if (st) all.set(st.runId, st);
        }
        for (const rec of this.runs.values()) {
            all.set(rec.runId, this.view(rec));
        }
        return [...all.values()]
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, limit)
            .map((s) => ({
                runId: s.runId,
                label: s.label,
                status: s.status,
                statusText: s.statusText,
                verdict: s.verdict,
                verdictText: s.verdictText,
                createdAt: s.createdAt,
                startedAt: s.startedAt,
                macroName: s.macroName,
            }));
    }

    /** 取已暂停运行的引擎(inspect / try_step 用);不在暂停报错 */
    pausedRunner(runId: string): { runner: MacroRunner; dir: string; baseDir: string } {
        const rec = this.get(runId);
        if (rec.status !== 'paused' || !rec.runner) {
            throw new Error(`这次运行当前是「${STATUS_TEXT[rec.status]}」;只有「已暂停」时才能查看页面或临时执行步骤。`);
        }
        return { runner: rec.runner, dir: rec.dir, baseDir: rec.opts.macro.baseDir ?? process.cwd() };
    }

    /** 服务退出:不再接新运行,所有运行停下,最多等 waitMs,没结束的标「已中断」 */
    async shutdown(waitMs = 10000): Promise<void> {
        if (this.closing) return;
        this.closing = true;
        for (const id of this.queue.splice(0)) {
            const rec = this.runs.get(id);
            if (rec) {
                rec.shuttingDown = true;
                this.finish(rec, { ok: false, cancelled: true, assertions: [] });
            }
        }
        const active = [...this.runs.values()].filter((r) => !isTerminal(r.status));
        for (const rec of active) {
            rec.shuttingDown = true;
            this.stopRunner(rec);
        }
        await Promise.race([Promise.all(active.map((r) => r.done)), new Promise((r) => setTimeout(r, waitMs))]);
        for (const rec of active) {
            if (!isTerminal(rec.status)) {
                this.finish(rec, { ok: false, cancelled: true, assertions: [] });
            }
        }
    }
}
