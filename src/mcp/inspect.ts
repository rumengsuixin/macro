// 暂停时只读查看页面:截图 / 页面骨架(由浅入深)/ 按选择器查询。
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';

const INSPECT_TIMEOUT = 5000;
/** 截图单独放宽:冷启动时字体加载可能超过 5 秒 */
const SHOT_TIMEOUT = 15000;

/** 截图:给了 selector 截该元素(取第一个),否则截可视区域或整页;同时存盘 */
export async function screenshot(
    page: Page,
    dir: string,
    opts: { selector?: string; fullPage?: boolean }
): Promise<{ file: string; data: Buffer }> {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `inspect-${Date.now()}.png`);
    let data: Buffer;
    if (opts.selector) {
        const loc = page.locator(opts.selector);
        let n: number;
        try {
            n = await loc.count();
        } catch (e) {
            throw new Error(`参数 selector 写法有误:${firstLine(e)}`);
        }
        if (n === 0) {
            throw new Error(`参数 selector「${opts.selector}」在当前页面上一个元素都没匹配到。`);
        }
        data = await loc.first().screenshot({ path: file, timeout: SHOT_TIMEOUT });
    } else {
        data = await page.screenshot({ path: file, fullPage: opts.fullPage === true, timeout: SHOT_TIMEOUT });
    }
    return { file, data };
}

export interface QueryItem {
    index: number;
    tag: string;
    visible: boolean;
    text: string;
    attrs?: Record<string, string | null>;
}

/** 按选择器查询:匹配总数 + 前 limit 个的可见性、完整文字、指定属性 */
export async function query(
    page: Page,
    selector: string,
    limit: number,
    attrs: string[]
): Promise<{ selector: string; count: number; items: QueryItem[] }> {
    const loc = page.locator(selector);
    let count: number;
    try {
        count = await loc.count();
    } catch (e) {
        throw new Error(`参数 selector 写法有误:${firstLine(e)}`);
    }
    const items: QueryItem[] = [];
    for (let i = 0; i < Math.min(count, limit); i += 1) {
        const el = loc.nth(i);
        const visible = await el.isVisible().catch(() => false);
        const info = await el
            .evaluate(
                (node: Element, names: string[]) => {
                    const h = node as HTMLElement;
                    const text = (h.innerText ?? node.textContent ?? '').replace(/[ \t]+\n/g, '\n').trim();
                    const a: Record<string, string | null> = {};
                    for (const n of names) a[n] = node.getAttribute(n);
                    return { tag: node.tagName.toLowerCase(), text, a };
                },
                attrs,
                { timeout: INSPECT_TIMEOUT }
            )
            .catch(() => ({ tag: '?', text: '', a: {} as Record<string, string | null> }));
        items.push({
            index: i + 1,
            tag: info.tag,
            visible,
            text: info.text,
            ...(attrs.length ? { attrs: info.a } : {}),
        });
    }
    return { selector, count, items };
}

export interface SnapshotOptions {
    mode: 'dom' | 'aria';
    selector?: string;
    depth: number;
    includeHidden: boolean;
}

/** 页面骨架:只展开 depth 层,其余折叠并标明数量;不静默丢弃任何部分 */
export async function snapshot(page: Page, o: SnapshotOptions): Promise<string> {
    if (o.mode === 'aria') {
        const loc = page.locator(o.selector ?? 'body').first();
        if (o.selector) {
            const n = await page
                .locator(o.selector)
                .count()
                .catch((e) => {
                    throw new Error(`参数 selector 写法有误:${firstLine(e)}`);
                });
            if (n === 0) {
                throw new Error(`参数 selector「${o.selector}」在当前页面上一个元素都没匹配到。`);
            }
        }
        const yaml = await loc.ariaSnapshot({ timeout: INSPECT_TIMEOUT });
        return condenseAria(yaml, o.depth);
    }
    const r = await page.evaluate(domOutline, {
        selector: o.selector ?? null,
        depth: o.depth,
        includeHidden: o.includeHidden,
    });
    if (r.error) {
        throw new Error(r.error);
    }
    return r.text;
}

/** 在页面里执行:生成 DOM 骨架文字。必须自包含(会被序列化进页面) */
function domOutline(args: { selector: string | null; depth: number; includeHidden: boolean }): {
    text: string;
    error?: string;
} {
    const SKIP = ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'BASE'];
    const KEEP_ATTRS = ['name', 'role', 'aria-label', 'type', 'href', 'placeholder', 'title', 'alt', 'for'];
    let root: Element | null;
    try {
        root = args.selector ? document.querySelector(args.selector) : document.body;
    } catch {
        return { text: '', error: `参数 selector「${args.selector}」不是合法的 CSS 选择器(DOM 骨架只支持 CSS 选择器)。` };
    }
    if (!root) {
        return { text: '', error: `参数 selector「${args.selector}」在当前页面上一个元素都没匹配到。` };
    }
    const short = (s: string, n: number): string => {
        const t = s.replace(/\s+/g, ' ').trim();
        return t.length > n ? `${t.slice(0, Math.max(20, n - 20))}…(共 ${t.length} 字)` : t;
    };
    const isVisible = (el: Element): boolean => {
        if (el.getClientRects().length === 0) return false;
        return getComputedStyle(el).visibility !== 'hidden';
    };
    const kids = (el: Element): Element[] => Array.from(el.children).filter((c) => !SKIP.includes(c.tagName));
    const describe = (el: Element): string => {
        const tag = el.tagName.toLowerCase();
        let s = tag;
        if (el.id) s += `#${el.id}`;
        const cls = Array.from(el.classList).filter((c) => c.length <= 24 && !/\d{4,}|[A-Za-z0-9]{6,}_[A-Za-z0-9]/.test(c));
        s += cls.slice(0, 3).map((c) => `.${c}`).join('');
        if (cls.length > 3) s += `(另 ${cls.length - 3} 个 class)`;
        for (const a of Array.from(el.attributes)) {
            if (a.name.startsWith('data-') || KEEP_ATTRS.includes(a.name)) {
                s += ` [${a.name}=${short(a.value, 60)}]`;
            }
        }
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            if (el instanceof HTMLInputElement && el.type === 'password') {
                s += el.value ? ` (已填 ${el.value.length} 位)` : '';
            } else if (el.value) {
                s += ` value="${short(el.value, 60)}"`;
            }
        }
        let text = '';
        const children = kids(el);
        if (children.length === 0 && tag !== 'svg') {
            text = (el as HTMLElement).innerText ?? el.textContent ?? '';
        } else {
            text = Array.from(el.childNodes)
                .filter((n) => n.nodeType === Node.TEXT_NODE)
                .map((n) => n.textContent ?? '')
                .join(' ');
        }
        text = short(text, 80);
        if (text) s += ` "${text}"`;
        return s;
    };
    const signature = (el: Element): string =>
        `${el.tagName}.${Array.from(el.classList).sort().join('.')}|${kids(el)
            .map((c) => c.tagName)
            .join(',')}`;
    const lines: string[] = [];
    const walk = (el: Element, level: number): void => {
        const pad = '  '.repeat(level);
        const all = el.tagName.toLowerCase() === 'svg' ? [] : kids(el);
        const shown = args.includeHidden ? all : all.filter(isVisible);
        const hiddenN = all.length - shown.length;
        if (level >= args.depth || el.tagName.toLowerCase() === 'svg') {
            const n = el.querySelectorAll('*').length;
            lines.push(pad + describe(el) + (n > 0 ? `  ▸ 下面还有 ${n} 个元素` : ''));
            return;
        }
        lines.push(pad + describe(el));
        for (let i = 0; i < shown.length; ) {
            const sig = signature(shown[i]);
            let j = i + 1;
            while (j < shown.length && signature(shown[j]) === sig) j += 1;
            const run = j - i;
            const keep = run > 3 ? 3 : run;
            for (let k = i; k < i + keep; k += 1) walk(shown[k], level + 1);
            if (run > 3) {
                const first = shown[i];
                const name = first.tagName.toLowerCase() + Array.from(first.classList).slice(0, 2).map((c) => `.${c}`).join('');
                lines.push(`${pad}  … 同结构的 ${name} 还有 ${run - 3} 个(用 query 或 :nth-child 选择器查看)`);
            }
            i = j;
        }
        if (hiddenN > 0) {
            lines.push(`${pad}  (另有 ${hiddenN} 个隐藏元素,传 includeHidden=true 查看)`);
        }
    };
    walk(root, 0);
    return { text: lines.join('\n') };
}

interface AriaNode {
    line: string;
    children: AriaNode[];
}

/** 无障碍树 YAML → 只展开 depth 层;同类连续兄弟只留前 3 个;长文字只留开头并标全长 */
export function condenseAria(yaml: string, depth: number): string {
    const root: AriaNode = { line: '', children: [] };
    const stack: Array<{ node: AriaNode; indent: number }> = [{ node: root, indent: -1 }];
    for (const raw of yaml.split(/\r?\n/)) {
        if (!raw.trim()) continue;
        const indent = raw.length - raw.trimStart().length;
        while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
        const node: AriaNode = { line: raw.trim(), children: [] };
        stack[stack.length - 1].node.children.push(node);
        stack.push({ node, indent });
    }
    const shortText = (s: string): string =>
        s
            .replace(/"((?:[^"\\]|\\.){81,})"/g, (_w, t: string) => `"${t.slice(0, 60)}…(共 ${t.length} 字)"`)
            .replace(/^(- [\w-]+(?: "[^"]*")?(?: \[[^\]]*\])*: )(.{81,})$/, (_w, h: string, t: string) => `${h}${t.slice(0, 60)}…(共 ${t.length} 字)`);
    const count = (n: AriaNode): number => n.children.reduce((s, c) => s + 1 + count(c), 0);
    const role = (n: AriaNode): string => (n.line.match(/^- ([\w-]+)/)?.[1] ?? n.line);
    const out: string[] = [];
    const walk = (nodes: AriaNode[], level: number): void => {
        const pad = '  '.repeat(level);
        for (let i = 0; i < nodes.length; ) {
            const r = role(nodes[i]);
            let j = i + 1;
            while (j < nodes.length && role(nodes[j]) === r) j += 1;
            const run = j - i;
            const keep = run > 3 ? 3 : run;
            for (let k = i; k < i + keep; k += 1) {
                const n = nodes[k];
                if (level >= depth && n.children.length > 0) {
                    out.push(`${pad}${shortText(n.line)}  ▸ 下面还有 ${count(n)} 项`);
                } else {
                    out.push(pad + shortText(n.line));
                    walk(n.children, level + 1);
                }
            }
            if (run > 3) {
                out.push(`${pad}… 同类的 ${r} 还有 ${run - 3} 项(用 query 或 selector 展开查看)`);
            }
            i = j;
        }
    };
    walk(root.children, 0);
    return out.join('\n');
}

function firstLine(e: unknown): string {
    return (e instanceof Error ? e.message : String(e)).split('\n')[0];
}
