// 旁路监听 · 调度层:多个任务共享有限的并发额度,按「谁先到点谁先跑」排队。
//
// ── 为什么单拎出来 ────────────────────────────────────────────────────
// 只有一个任务时,「节奏」就是门面里那条 setTimeout 链,不值得单独成层。
// 多任务之后它要解决的是一件新事:**两个任务同时到点怎么办**。
// 各自 setTimeout 的结果是瞬时尖峰 —— N 个任务同时到点就同时开 N 扇窗、同时跑 N 次采集,
// 而用户的浏览器和这台机器顶不住的正是这个峰值(窗口池管的是「留几扇窗」,
// 管不了「同一瞬间有几个任务在采」)。故这里限并发:到点的排队,轮到了才跑。
//
// ── 它刻意不知道「监听」是什么 ────────────────────────────────────────
// 只认 {键, 间隔, 跑一轮}。因此可以完全离线自检(注入时钟,不碰浏览器),
// 也不会在加新监听能力时被迫跟着改。
//
// ── 一个有意的取舍:自动续期,而不是让调用方自己排下一轮 ────────────────
// 若把「排下一轮」交给调用方,忘了排 = 任务静悄悄停了,而**看起来**一切正常(没有报错);
// 排早了 = 上一轮没跑完就叠下一轮。两个都是静默故障。
// 所以续期由这里做:一轮**跑完**才按间隔排下一轮 —— 等价于原来那条 setTimeout 链的语义
// (绝不叠轮),只是现在中间多了一道并发闸。
import { logError } from './logger';

/** 一个被调度的任务 */
interface Job {
    key: string;
    /** 跑一轮。抛错不会终止调度 —— 监听是长跑任务,单轮失败只该由调用方自己报告 */
    run: () => Promise<void>;
    /** 两轮之间的间隔(毫秒) */
    intervalMs: number;
    /** 下次到点的绝对时间 */
    dueAt: number;
    /** 这一轮正在跑(在跑的任务不参与排队,避免叠轮) */
    running: boolean;
    /** 登记顺序。同时到点时按先来后到,让顺序可预期(而不是看 Map 迭代运气) */
    seq: number;
}

export interface WatchSchedulerOptions {
    /** 同一瞬间最多几个任务在跑一轮,缺省 2 */
    concurrency?: number;
    /** 时钟。仅自检注入,生产恒为 Date.now */
    now?: () => number;
}

/** 并发上限缺省值:峰值 = 它 + 常驻窗口,与任务总数无关 */
const DEFAULT_CONCURRENCY = 2;

export class WatchScheduler {
    private readonly jobs = new Map<string, Job>();
    private readonly concurrency: number;
    private readonly now: () => number;
    private timer: NodeJS.Timeout | null = null;
    private running = 0;
    private seq = 0;
    private stopped = true;

    constructor(opts: WatchSchedulerOptions = {}) {
        this.concurrency = Math.max(1, Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY));
        this.now = opts.now ?? Date.now;
    }

    /** 在排队或在跑的任务数 */
    get size(): number {
        return this.jobs.size;
    }

    /** 此刻有几个任务正在跑一轮 */
    get runningCount(): number {
        return this.running;
    }

    /** 某个任务下次到点的绝对时间(窗口池的 Belady 置换与闲置判据都要它)。没登记则 undefined */
    dueAt(key: string): number | undefined {
        return this.jobs.get(key)?.dueAt;
    }

    has(key: string): boolean {
        return this.jobs.has(key);
    }

    /** 开始调度。此前 add 进来的任务不会自己跑 —— 装配期要能先把任务备齐再一起放行 */
    start(): void {
        this.stopped = false;
        this.arm();
    }

    /**
     * 停止调度。**不等**正在跑的那一轮 —— 那一轮由调用方自己的收尾负责,
     * 在这里等会让「点了停止半天没反应」。已在跑的轮次结束后不会再续期。
     */
    stop(): void {
        this.stopped = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    /**
     * 登记一个任务。
     * @param firstDelayMs 首轮延时,缺省 0 = 立刻跑一轮(而不是干等一个间隔才有第一份数据)
     */
    add(key: string, intervalMs: number, run: () => Promise<void>, firstDelayMs = 0): void {
        this.jobs.set(key, {
            key,
            run,
            intervalMs: Math.max(1, Math.floor(intervalMs)),
            dueAt: this.now() + Math.max(0, firstDelayMs),
            running: false,
            seq: this.seq++,
        });
        this.arm();
    }

    /** 注销一个任务。正在跑的那一轮跑完即止,不会再续期 */
    remove(key: string): void {
        this.jobs.delete(key);
        this.arm();
    }

    /** 改间隔(用户中途调了频率)。下一轮起生效,不打断正在跑的这一轮 */
    setInterval(key: string, intervalMs: number): void {
        const job = this.jobs.get(key);
        if (job) {
            job.intervalMs = Math.max(1, Math.floor(intervalMs));
        }
    }

    /**
     * 把某个任务的下次到点时间**提前到现在**(用户手动点「立刻跑一轮」)。
     * 正在跑的不动 —— 那本来就是「现在」。
     */
    runNow(key: string): void {
        const job = this.jobs.get(key);
        if (job && !job.running) {
            job.dueAt = this.now();
            this.arm();
        }
    }

    /**
     * 把到点的任务尽量放出去。**自检可直接调**(注入时钟后不必真等)。
     * @returns 这一次实际放出去几个
     */
    pump(): number {
        if (this.stopped) {
            return 0;
        }
        const now = this.now();
        const due = [...this.jobs.values()]
            .filter((j) => !j.running && j.dueAt <= now)
            // 先到点的先跑;同时到点按登记先后 —— 顺序可预期比「看 Map 运气」重要
            .sort((a, b) => a.dueAt - b.dueAt || a.seq - b.seq);
        let started = 0;
        for (const job of due) {
            if (this.running >= this.concurrency) {
                break; // 满了就留在队里,等有轮次跑完再放
            }
            this.launch(job);
            started++;
        }
        this.arm();
        return started;
    }

    /** 放一个任务出去跑,并在它跑完后续期 + 再泵一次(此刻刚空出一个并发位) */
    private launch(job: Job): void {
        job.running = true;
        this.running++;
        void (async () => {
            try {
                await job.run();
            } catch (err) {
                // 调用方(任务层)自己会把单轮失败报给 UI;这里只兜住异常不让它掀掉调度器。
                const msg = err instanceof Error ? err.message : String(err);
                logError(`旁路监听:任务 ${job.key} 这一轮抛出未处理异常(调度继续):${msg}`);
            } finally {
                job.running = false;
                this.running--;
                // 续期从**跑完**算起,而不是从到点算起 —— 否则一轮跑得比间隔还久时会连着叠轮。
                // 任务可能在这一轮里被注销了,那就不必再排。
                if (this.jobs.get(job.key) === job) {
                    job.dueAt = this.now() + job.intervalMs;
                }
                this.pump();
            }
        })();
    }

    /** 按「最早到点的那个」重排定时器。满槽时不排 —— 有轮次跑完自会再泵 */
    private arm(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.stopped || this.running >= this.concurrency) {
            return;
        }
        let next = Infinity;
        for (const job of this.jobs.values()) {
            if (!job.running && job.dueAt < next) {
                next = job.dueAt;
            }
        }
        if (!Number.isFinite(next)) {
            return; // 没有可排的
        }
        const delay = Math.max(0, next - this.now());
        this.timer = setTimeout(() => {
            this.timer = null;
            this.pump();
        }, delay);
    }
}
