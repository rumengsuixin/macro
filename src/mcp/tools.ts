// 11 个 MCP 工具:zod 校验参数 → 调运行管理 / 校验 / 查看模块 → 组装返回。错误一律中文。
import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Macro, Step } from '../core/macro-types';
import type { McpConfig } from './config';
import { RunManager } from './run-manager';
import { buildSchemaDoc } from './step-schema';
import { checkStepShape, checkUploadFiles, findPlaceholders, prepareMacro, type Issue } from './validate';
import { query, screenshot, snapshot } from './inspect';

const MAX_IMAGES = 5;

function text(obj: unknown): CallToolResult {
    return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

function fail(message: string): CallToolResult {
    return { isError: true, content: [{ type: 'text', text: message }] };
}

/** 包一层:处理函数抛的错转成 isError 中文结果 */
function guard<A>(fn: (args: A) => Promise<CallToolResult> | CallToolResult): (args: A) => Promise<CallToolResult> {
    return async (args: A) => {
        try {
            return await fn(args);
        } catch (e) {
            return fail(e instanceof Error ? e.message : String(e));
        }
    };
}

function issuesText(list: Issue[]): string {
    return list
        .map((i) => {
            const where = [i.step ? `第 ${i.step} 步` : '宏顶层', i.type ? `(${i.type})` : '', i.field ? ` 字段 ${i.field}` : ''].join('');
            return `- ${where}:${i.message}`;
        })
        .join('\n');
}

const runIdArg = z
    .string({ error: '参数 runId 必须是文字(macro_run 返回的那个 runId)' })
    .min(1, '参数 runId 不能为空');
const varsArg = z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]), {
        error: '参数 vars 应该是 {名字: 值} 对象,值只能是文字 / 数字 / true false',
    })
    .optional()
    .describe('运行前把宏里的 {{名字}} 原样替换成对应的值');
const fileArg = z
    .string()
    .optional()
    .describe('宏文件路径(相对路径按第一个 allowedRoot 解析);与 macro 二选一');
const macroArg = z
    .union([z.record(z.string(), z.unknown()), z.string()])
    .optional()
    .describe('直接传宏 JSON 对象;与 file 二选一');
const sessionArg = z.string().optional().describe('会话名,缺省为当前会话');

export function registerTools(server: McpServer, manager: RunManager, cfg: McpConfig): void {
    server.registerTool(
        'macro_schema',
        {
            title: '宏格式说明',
            description:
                '返回宏的全部格式说明:宏顶层字段、15 种步骤及每个字段(类型/必填/可选值/说明)、assert 的 8 种检查各要填哪些字段、一个示例。写宏前先调它。',
            inputSchema: {},
        },
        guard(() => text(buildSchemaDoc()))
    );

    server.registerTool(
        'macro_validate',
        {
            title: '静态检查宏',
            description:
                '不开浏览器,静态检查一个宏:不认识的步骤类型、缺必填字段、字段类型不对、未知字段(警告)、上传文件不存在或超出允许目录、没替换的 {{占位}}。返回错误和警告清单,定位到第几步(从 1 起)。',
            inputSchema: { file: fileArg, macro: macroArg, vars: varsArg },
        },
        guard((a: { file?: string; macro?: unknown; vars?: Record<string, string | number | boolean> }) => {
            const p = prepareMacro(a, cfg.allowedRoots);
            return text({
                ok: p.report.ok,
                macroFile: p.macroFile ?? null,
                baseDir: p.baseDir,
                errors: p.report.errors,
                warnings: p.report.warnings,
            });
        })
    );

    server.registerTool(
        'macro_run',
        {
            title: '开始运行宏',
            description:
                '开始一次运行,立刻返回 runId,不等跑完。开跑前会先做 macro_validate 的检查,有错误直接拒绝。' +
                '之后用 macro_wait 等暂停或结束,用 macro_result 取结果。宏里的 pause 步骤:pauseMode=handoff(默认)停下等你调 macro_resume;fail 时这一步直接失败。',
            inputSchema: {
                file: fileArg,
                macro: macroArg,
                vars: varsArg,
                headless: z.boolean().optional().describe('无头运行;缺省用服务启动时的设置'),
                assertOnFail: z
                    .enum(['stop', 'continue'], { error: '参数 assertOnFail 只能是 stop 或 continue' })
                    .optional()
                    .describe('覆盖宏里的 assertOnFail:检查失败时 stop=停下,continue=记下继续跑'),
                actionTimeoutMs: z
                    .number({ error: '参数 actionTimeoutMs 必须是数字(毫秒)' })
                    .int('参数 actionTimeoutMs 必须是整数')
                    .min(1000, '参数 actionTimeoutMs 不能小于 1000 毫秒')
                    .max(600000, '参数 actionTimeoutMs 不能大于 600000 毫秒')
                    .optional()
                    .describe('单个动作最多等多久(毫秒),缺省 20000'),
                pauseMode: z
                    .enum(['handoff', 'fail'], { error: '参数 pauseMode 只能是 handoff 或 fail' })
                    .optional()
                    .describe('handoff(默认)= 遇到 pause 停下等 agent;fail = 无人值守,遇到 pause 这一步直接失败'),
                label: z.string().optional().describe('给这次运行起个名字'),
            },
        },
        guard(
            (a: {
                file?: string;
                macro?: unknown;
                vars?: Record<string, string | number | boolean>;
                headless?: boolean;
                assertOnFail?: 'stop' | 'continue';
                actionTimeoutMs?: number;
                pauseMode?: 'handoff' | 'fail';
                label?: string;
            }) => {
                const p = prepareMacro(a, cfg.allowedRoots);
                if (!p.report.ok) {
                    return fail(`宏没通过检查,没有开始运行。问题如下:\n${issuesText(p.report.errors)}`);
                }
                const macro = { ...p.macro, baseDir: p.baseDir } as unknown as Macro;
                const st = manager.create({
                    macro,
                    macroFile: p.macroFile,
                    label: a.label,
                    headless: a.headless,
                    actionTimeoutMs: a.actionTimeoutMs ?? 20000,
                    pauseMode: a.pauseMode ?? 'handoff',
                });
                return text({
                    runId: st.runId,
                    status: st.status,
                    statusText: st.statusText,
                    queuePosition: st.queuePosition,
                    warnings: p.report.warnings.length ? p.report.warnings : undefined,
                });
            }
        )
    );

    server.registerTool(
        'macro_wait',
        {
            title: '等待运行到某个状态',
            description:
                '等到运行到达指定状态再返回,避免反复轮询。until:paused=等到暂停(已结束则立即返回 reached=false);finished=等到结束(含取消/中断);' +
                'any=状态有任何变化(已暂停或已结束时立即返回)。到 timeoutMs 还没等到就返回当前状态,reached=false。返回内容同 macro_status。',
            inputSchema: {
                runId: runIdArg,
                until: z.enum(['paused', 'finished', 'any'], { error: '参数 until 只能是 paused / finished / any' }),
                timeoutMs: z
                    .number({ error: '参数 timeoutMs 必须是数字(毫秒)' })
                    .int('参数 timeoutMs 必须是整数')
                    .min(0, '参数 timeoutMs 不能是负数')
                    .max(60000, '参数 timeoutMs 最大 60000 毫秒')
                    .optional()
                    .describe('最多等多久(毫秒),缺省 30000,上限 60000'),
            },
        },
        guard(async (a: { runId: string; until: 'paused' | 'finished' | 'any'; timeoutMs?: number }) =>
            text(await manager.wait(a.runId, a.until, a.timeoutMs ?? 30000))
        )
    );

    server.registerTool(
        'macro_status',
        {
            title: '查看运行状态',
            description:
                '返回状态(排队/运行中/已暂停/已结束/已取消/已中断)、当前第几步(从 1 起)及描述、已用时间、到目前为止检查通过/失败数;' +
                '暂停时另给暂停原因和第几步;排队时另给位次和在等哪些 runId。',
            inputSchema: { runId: runIdArg },
        },
        guard((a: { runId: string }) => text(manager.status(a.runId)))
    );

    server.registerTool(
        'macro_resume',
        {
            title: '从暂停处继续',
            description: '让已暂停的运行继续往下跑。不在「已暂停」状态时报错。',
            inputSchema: { runId: runIdArg },
        },
        guard((a: { runId: string }) => text(manager.resume(a.runId)))
    );

    server.registerTool(
        'macro_cancel',
        {
            title: '取消运行',
            description: '停止运行并关掉这次的浏览器。排队中的直接移出队列。已结束的报错。',
            inputSchema: { runId: runIdArg },
        },
        guard(async (a: { runId: string }) => text(await manager.cancel(a.runId)))
    );

    server.registerTool(
        'macro_result',
        {
            title: '取运行结果',
            description:
                '取已结束运行的完整结果:结论(通过/失败/取消/中断)、出错的那一步、每条检查(期望/实际/截图)、开始结束时间、日志最后 200 行。' +
                'includeImages=true 时把失败截图作为图片一起返回(最多 5 张)。还没结束会报错,先用 macro_wait。',
            inputSchema: {
                runId: runIdArg,
                includeImages: z.boolean().optional().describe('是否附上失败截图(最多 5 张)'),
            },
        },
        guard((a: { runId: string; includeImages?: boolean }) => {
            const r = manager.result(a.runId);
            const out = text(r);
            if (a.includeImages) {
                const files: string[] = [];
                if (r.error?.screenshot) files.push(r.error.screenshot);
                for (const x of r.assertions) {
                    if (!x.passed && x.screenshot) files.push(x.screenshot);
                }
                for (const f of [...new Set(files)].slice(0, MAX_IMAGES)) {
                    try {
                        out.content.push({ type: 'image', data: fs.readFileSync(f).toString('base64'), mimeType: 'image/png' });
                    } catch {
                        out.content.push({ type: 'text', text: `截图文件读不到:${f}` });
                    }
                }
            }
            return out;
        })
    );

    server.registerTool(
        'macro_runs',
        {
            title: '最近的运行',
            description: '列出最近的运行(含服务重启前存盘的):runId、label、状态、结论、开始时间,按创建时间倒序。',
            inputSchema: {
                limit: z
                    .number({ error: '参数 limit 必须是数字' })
                    .int('参数 limit 必须是整数')
                    .min(1, '参数 limit 至少为 1')
                    .optional()
                    .describe('最多列几条,缺省 20'),
            },
        },
        guard((a: { limit?: number }) => text(manager.list(a.limit ?? 20)))
    );

    server.registerTool(
        'macro_inspect',
        {
            title: '暂停时查看页面',
            description:
                '只在「已暂停」时可用,在这次运行自己的浏览器(带登录状态)里只读查看页面。action:' +
                'screenshot = 截图(给 selector 截元素,fullPage=true 截整页,否则截可视区域);' +
                'snapshot = 页面骨架,由浅入深:默认只展开 depth=3 层,看不见的元素不列,结构相同的一长串只列前 3 个,长文字只显示开头并标全长,' +
                '想看哪块就传 selector 再展开(mode=dom 默认,取渲染后的页面,不含 iframe 和 Shadow DOM 内部;mode=aria 为无障碍树);' +
                'query = 按选择器返回匹配个数,以及前 limit 个的可见性、完整文字、attrs 指定的属性。',
            inputSchema: {
                runId: runIdArg,
                session: sessionArg,
                action: z.enum(['screenshot', 'snapshot', 'query'], {
                    error: '参数 action 只能是 screenshot / snapshot / query',
                }),
                selector: z.string().optional().describe('screenshot:要截的元素;snapshot:从哪个元素开始展开;query:必填'),
                fullPage: z.boolean().optional().describe('screenshot 截整页(缺省只截可视区域)'),
                mode: z.enum(['dom', 'aria'], { error: '参数 mode 只能是 dom 或 aria' }).optional().describe('snapshot 的格式,缺省 dom'),
                depth: z
                    .number({ error: '参数 depth 必须是数字' })
                    .int('参数 depth 必须是整数')
                    .min(1, '参数 depth 至少为 1')
                    .max(20, '参数 depth 最大 20')
                    .optional()
                    .describe('snapshot 展开几层,缺省 3'),
                includeHidden: z.boolean().optional().describe('snapshot 是否列出看不见的元素,缺省 false'),
                limit: z
                    .number({ error: '参数 limit 必须是数字' })
                    .int('参数 limit 必须是整数')
                    .min(1, '参数 limit 至少为 1')
                    .optional()
                    .describe('query 返回前几个元素,缺省 10'),
                attrs: z.array(z.string()).optional().describe('query 要取的属性名'),
            },
        },
        guard(
            async (a: {
                runId: string;
                session?: string;
                action: 'screenshot' | 'snapshot' | 'query';
                selector?: string;
                fullPage?: boolean;
                mode?: 'dom' | 'aria';
                depth?: number;
                includeHidden?: boolean;
                limit?: number;
                attrs?: string[];
            }) => {
                const { runner, dir } = manager.pausedRunner(a.runId);
                const page = pageOf(runner, a.session);
                if (a.action === 'screenshot') {
                    const shot = await screenshot(page, path.join(dir, 'inspect'), a);
                    return {
                        content: [
                            { type: 'text', text: JSON.stringify({ file: shot.file, url: page.url() }, null, 2) },
                            { type: 'image', data: shot.data.toString('base64'), mimeType: 'image/png' },
                        ],
                    };
                }
                if (a.action === 'snapshot') {
                    const body = await snapshot(page, {
                        mode: a.mode ?? 'dom',
                        selector: a.selector,
                        depth: a.depth ?? 3,
                        includeHidden: a.includeHidden ?? false,
                    });
                    return text(`网址:${page.url()}\n格式:${a.mode ?? 'dom'},展开 ${a.depth ?? 3} 层\n\n${body}`);
                }
                if (!a.selector) {
                    return fail('action=query 时必须给 selector。');
                }
                return text({ url: page.url(), ...(await query(page, a.selector, a.limit ?? 10, a.attrs ?? [])) });
            }
        )
    );

    server.registerTool(
        'macro_try_step',
        {
            title: '暂停时试一步',
            description:
                '只在「已暂停」时可用,在这次运行的某个会话里临时执行一个步骤(格式同宏步骤,如 click / fill / hover / assert),' +
                '用来试选择器和交互。结果当场返回,不计入这次运行的检查结果。不支持 pause 和 session 步骤。',
            inputSchema: {
                runId: runIdArg,
                session: sessionArg,
                step: z.record(z.string(), z.unknown(), { error: '参数 step 应该是一个步骤对象,如 {"type":"click","selector":"#ok"}' }),
            },
        },
        guard(async (a: { runId: string; session?: string; step: Record<string, unknown> }) => {
            const { runner, baseDir } = manager.pausedRunner(a.runId);
            const errors: Issue[] = [];
            const warnings: Issue[] = [];
            checkStepShape(a.step, undefined, errors, warnings);
            checkUploadFiles(a.step, undefined, baseDir, cfg.allowedRoots, errors);
            for (const p of findPlaceholders(a.step)) {
                errors.push({ field: p.field, message: `占位 {{${p.name}}} 没有被替换` });
            }
            if (a.step.type === 'pause' || a.step.type === 'session') {
                errors.push({ field: 'type', message: `临时执行不支持「${String(a.step.type)}」步骤` });
            }
            if (errors.length) {
                return fail(`参数 step 有问题:\n${issuesText(errors)}`);
            }
            pageOf(runner, a.session); // 会话不存在时先报清楚
            const started = Date.now();
            let ok = true;
            let error: string | undefined;
            let assertResult: unknown;
            try {
                const r = await runner.tryStep(a.step as unknown as Step, a.session);
                if (r) {
                    ok = r.passed;
                    assertResult = {
                        passed: r.passed,
                        expected: r.expected,
                        actual: r.actual,
                        message: r.message,
                        screenshot: r.screenshot,
                    };
                }
            } catch (e) {
                ok = false;
                error = (e instanceof Error ? e.message : String(e)).split('\n')[0];
            }
            let url: string | null = null;
            try {
                url = runner.getSessionPage(a.session)?.url() ?? null;
            } catch {
                url = null;
            }
            return text({
                ok,
                elapsedMs: Date.now() - started,
                error,
                assert: assertResult,
                url,
                warnings: warnings.length ? warnings : undefined,
            });
        })
    );
}

function pageOf(runner: import('../core/macro-runner').MacroRunner, session?: string): import('playwright').Page {
    const s = runner.listSessions();
    if (session !== undefined && !s.names.includes(session)) {
        throw new Error(`参数 session:会话「${session}」不存在,当前有的会话:${s.names.join(' / ') || '(无)'}。`);
    }
    const page = runner.getSessionPage(session);
    if (!page) {
        throw new Error(`会话「${session ?? s.current}」没有打开着的页面。`);
    }
    return page;
}
