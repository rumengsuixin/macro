// 宏的静态检查 + {{占位}} 替换。纯逻辑,不开浏览器。
import fs from 'node:fs';
import path from 'node:path';
import {
    ASSERT_CHECK_SPECS,
    MACRO_FIELDS,
    STEP_FLAG_FIELDS,
    STEP_SPECS,
    stepSpec,
    type FieldSpec,
} from './step-schema';
import { checkAllowed } from './paths';

/** 一条问题。step 从 1 起,顶层问题不带 step */
export interface Issue {
    step?: number;
    type?: string;
    field?: string;
    message: string;
}

export interface ValidateReport {
    ok: boolean;
    errors: Issue[];
    warnings: Issue[];
}

/** {{名字}} 占位(名字两侧允许空白) */
const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;

/** 把对象里所有字符串值中的 {{名字}} 换成 vars[名字];没提供的名字原样保留。返回新对象,不改原对象 */
export function substituteVars<T>(value: T, vars: Record<string, string | number | boolean>): T {
    const names = Object.keys(vars);
    if (names.length === 0) {
        return value;
    }
    const walk = (v: unknown): unknown => {
        if (typeof v === 'string') {
            return v.replace(PLACEHOLDER, (whole, name: string) =>
                Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
            );
        }
        if (Array.isArray(v)) {
            return v.map(walk);
        }
        if (v && typeof v === 'object') {
            const out: Record<string, unknown> = {};
            for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
                out[k] = walk(x);
            }
            return out;
        }
        return v;
    };
    return walk(value) as T;
}

/** 找出值里剩下的 {{占位}}:返回 [字段路径, 占位名] 列表 */
export function findPlaceholders(value: unknown, base = ''): Array<{ field: string; name: string }> {
    const out: Array<{ field: string; name: string }> = [];
    const walk = (v: unknown, at: string): void => {
        if (typeof v === 'string') {
            for (const m of v.matchAll(PLACEHOLDER)) {
                out.push({ field: at, name: m[1] });
            }
        } else if (Array.isArray(v)) {
            v.forEach((x, i) => walk(x, `${at}[${i}]`));
        } else if (v && typeof v === 'object') {
            for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
                walk(x, at ? `${at}.${k}` : k);
            }
        }
    };
    walk(value, base);
    return out;
}

const KIND_TEXT: Record<FieldSpec['kind'], string> = {
    string: '文字',
    number: '数字',
    boolean: 'true / false',
    'string[]': '文字数组',
    point: '坐标对象 {x, y}',
    object: '对象',
    array: '数组',
};

function kindOk(kind: FieldSpec['kind'], v: unknown): boolean {
    switch (kind) {
        case 'string':
            return typeof v === 'string';
        case 'number':
            return typeof v === 'number' && Number.isFinite(v);
        case 'boolean':
            return typeof v === 'boolean';
        case 'string[]':
            return Array.isArray(v) && v.every((x) => typeof x === 'string');
        case 'point': {
            const p = v as { x?: unknown; y?: unknown } | null;
            return !!p && typeof p === 'object' && typeof p.x === 'number' && typeof p.y === 'number';
        }
        case 'object':
            return !!v && typeof v === 'object' && !Array.isArray(v);
        case 'array':
            return Array.isArray(v);
    }
}

/** 按字段说明检查一个对象:缺必填 / 类型不对 / 不在可选值里 → 错误;未知字段 → 警告 */
function checkFields(
    obj: Record<string, unknown>,
    fields: FieldSpec[],
    at: { step?: number; type?: string },
    errors: Issue[],
    warnings: Issue[],
    ignore: string[] = []
): void {
    for (const f of fields) {
        const v = obj[f.name];
        if (v === undefined) {
            if (f.required) {
                errors.push({ ...at, field: f.name, message: `缺少必填字段 ${f.name}(${f.desc})` });
            }
            continue;
        }
        if (!kindOk(f.kind, v)) {
            errors.push({ ...at, field: f.name, message: `字段 ${f.name} 应该是${KIND_TEXT[f.kind]},实际是 ${JSON.stringify(v)}` });
            continue;
        }
        if (f.enum && !f.enum.includes(v as string)) {
            errors.push({
                ...at,
                field: f.name,
                message: `字段 ${f.name} 的值 ${JSON.stringify(v)} 不认识,只能是:${f.enum.join(' / ')}`,
            });
        }
    }
    const known = new Set([...fields.map((f) => f.name), ...ignore]);
    for (const k of Object.keys(obj)) {
        if (!known.has(k)) {
            warnings.push({ ...at, field: k, message: `未知字段 ${k},引擎会忽略它(是不是拼错了?)` });
        }
    }
}

/** 检查单个步骤的结构(不含路径检查);step 从 1 起,try_step 时传 undefined */
export function checkStepShape(raw: unknown, stepNo: number | undefined, errors: Issue[], warnings: Issue[]): void {
    const at0 = { step: stepNo };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push({ ...at0, message: '步骤应该是一个对象,如 {"type":"click","selector":"#ok"}' });
        return;
    }
    const step = raw as Record<string, unknown>;
    const type = step.type;
    if (typeof type !== 'string') {
        errors.push({ ...at0, field: 'type', message: '缺少步骤类型 type' });
        return;
    }
    const spec = stepSpec(type);
    if (!spec) {
        errors.push({
            ...at0,
            type,
            field: 'type',
            message: `不认识的步骤类型「${type}」,可用的有:${STEP_SPECS.map((s) => s.type).join(' / ')}`,
        });
        return;
    }
    const at = { step: stepNo, type };
    checkFields(step, [...spec.fields, ...STEP_FLAG_FIELDS], at, errors, warnings, ['type']);

    if (type === 'assert' && typeof step.check === 'string') {
        const cs = ASSERT_CHECK_SPECS.find((c) => c.check === step.check);
        if (cs) {
            for (const need of cs.requires) {
                const v = step[need];
                const empty = v === undefined || (typeof v === 'string' && need !== 'value' && v.trim() === '');
                if (empty) {
                    errors.push({ ...at, field: need, message: `检查 ${cs.check} 必须填 ${need}` });
                }
            }
            if (cs.check === 'count' && typeof step.count === 'number' && step.count < 0) {
                errors.push({ ...at, field: 'count', message: 'count 不能是负数' });
            }
            if (cs.check === 'textMatches' && typeof step.value === 'string') {
                try {
                    new RegExp(step.value, typeof step.flags === 'string' ? step.flags : '');
                } catch (e) {
                    errors.push({ ...at, field: 'value', message: `正则写法有误:${(e as Error).message}` });
                }
            }
        }
    }
    if (type === 'drag' && step.target === undefined && (step.from === undefined || step.to === undefined)) {
        errors.push({ ...at, field: 'from', message: '没给 target 时是「元素内划动」,from 和 to 都要给' });
    }
    if (type === 'upload') {
        if (step.selector === undefined && step.trigger === undefined) {
            errors.push({ ...at, field: 'selector', message: 'selector(直传)和 trigger(弹框)至少要给一个' });
        }
        if (Array.isArray(step.files) && step.files.length === 0) {
            errors.push({ ...at, field: 'files', message: 'files 不能为空' });
        }
    }
}

/** 检查上传步骤的文件:在不在允许目录内、存不存在 */
export function checkUploadFiles(
    raw: unknown,
    stepNo: number | undefined,
    baseDir: string,
    roots: string[],
    errors: Issue[]
): void {
    const step = raw as { type?: unknown; files?: unknown };
    if (!step || step.type !== 'upload' || !Array.isArray(step.files)) {
        return;
    }
    step.files.forEach((f, i) => {
        if (typeof f !== 'string' || /\{\{[^{}]+\}\}/.test(f)) {
            return; // 类型不对 / 还有占位:别处已报
        }
        const abs = path.resolve(baseDir, f);
        const r = checkAllowed(abs, roots, `第 ${i + 1} 个上传文件`);
        if (r.error !== undefined) {
            errors.push({ step: stepNo, type: 'upload', field: `files[${i}]`, message: r.error });
            return;
        }
        let ok = false;
        try {
            ok = fs.statSync(r.path).isFile();
        } catch {
            ok = false;
        }
        if (!ok) {
            errors.push({ step: stepNo, type: 'upload', field: `files[${i}]`, message: `上传文件不存在:${abs}` });
        }
    });
}

/** 完整检查一个宏(已做过占位替换)。baseDir 为已解析的绝对路径 */
export function validateMacro(macro: unknown, baseDir: string, roots: string[]): ValidateReport {
    const errors: Issue[] = [];
    const warnings: Issue[] = [];
    if (!macro || typeof macro !== 'object' || Array.isArray(macro)) {
        errors.push({ message: '宏应该是一个 JSON 对象' });
        return { ok: false, errors, warnings };
    }
    const m = macro as Record<string, unknown>;
    checkFields(m, MACRO_FIELDS, {}, errors, warnings);

    const bd = checkAllowed(baseDir, roots, 'baseDir');
    if (bd.error !== undefined) {
        errors.push({ field: 'baseDir', message: bd.error });
    }

    if (Array.isArray(m.steps)) {
        m.steps.forEach((s, i) => {
            checkStepShape(s, i + 1, errors, warnings);
            if (bd.path) {
                checkUploadFiles(s, i + 1, bd.path, roots, errors);
            }
            for (const p of findPlaceholders(s)) {
                errors.push({
                    step: i + 1,
                    type: (s as { type?: string })?.type,
                    field: p.field,
                    message: `占位 {{${p.name}}} 没有被替换,请在 vars 里提供 ${p.name}`,
                });
            }
        });
    }
    for (const key of ['extract', 'postProcess']) {
        for (const p of findPlaceholders(m[key], key)) {
            warnings.push({
                field: p.field,
                message: `{{${p.name}}} 没有被替换;如果它是文件名模板可以忽略,否则请在 vars 里提供`,
            });
        }
    }
    return { ok: errors.length === 0, errors, warnings };
}

export interface MacroInput {
    file?: string;
    macro?: unknown;
}

export interface LoadedMacro {
    macro: Record<string, unknown>;
    /** file 方式时的宏文件真实路径 */
    macroFile?: string;
}

/** baseDir 解析为绝对路径:相对路径按宏文件目录(file 方式)或第一个 allowedRoot(macro 方式) */
export function resolveBaseDir(macro: Record<string, unknown>, macroFile: string | undefined, roots: string[]): string {
    const bd = typeof macro.baseDir === 'string' && macro.baseDir !== '' ? macro.baseDir : '.';
    return path.resolve(macroFile ? path.dirname(macroFile) : roots[0], bd);
}

/** 读取宏:file / macro 二选一;file 相对路径按第一个 allowedRoot 解析。出错抛中文 Error */
export function loadMacro(input: MacroInput, roots: string[]): LoadedMacro {
    const hasFile = typeof input.file === 'string' && input.file !== '';
    const hasMacro = input.macro !== undefined && input.macro !== null;
    if (hasFile === hasMacro) {
        throw new Error('参数 file 和 macro 必须二选一:file 传宏文件路径,macro 直接传宏 JSON 对象。');
    }
    if (hasFile) {
        const abs = path.resolve(roots[0], input.file as string);
        const r = checkAllowed(abs, roots, '参数 file');
        if (r.error !== undefined) {
            throw new Error(r.error);
        }
        let text: string;
        try {
            text = fs.readFileSync(r.path, 'utf-8');
        } catch (e) {
            throw new Error(`参数 file:读不了宏文件 ${r.path}(${(e as Error).message})`);
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(text.replace(/^﻿/, ''));
        } catch (e) {
            throw new Error(`参数 file:宏文件不是合法 JSON(${(e as Error).message})`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('参数 file:宏文件内容应该是一个 JSON 对象');
        }
        return { macro: parsed as Record<string, unknown>, macroFile: r.path };
    }
    let macro = input.macro;
    if (typeof macro === 'string') {
        try {
            macro = JSON.parse(macro);
        } catch (e) {
            throw new Error(`参数 macro:不是合法 JSON(${(e as Error).message})`);
        }
    }
    if (!macro || typeof macro !== 'object' || Array.isArray(macro)) {
        throw new Error('参数 macro 应该是一个宏 JSON 对象');
    }
    return { macro: macro as Record<string, unknown> };
}

export interface PreparedMacro {
    macro: Record<string, unknown>;
    macroFile?: string;
    baseDir: string;
    report: ValidateReport;
}

/** 读宏 → 替换占位 → 覆盖 assertOnFail → 解析 baseDir → 静态检查。macro_validate 与 macro_run 共用 */
export function prepareMacro(
    input: MacroInput & { vars?: Record<string, string | number | boolean>; assertOnFail?: string },
    roots: string[]
): PreparedMacro {
    const loaded = loadMacro(input, roots);
    const macro = substituteVars(loaded.macro, input.vars ?? {});
    if (input.assertOnFail) {
        macro.assertOnFail = input.assertOnFail;
    }
    const baseDir = resolveBaseDir(macro, loaded.macroFile, roots);
    const report = validateMacro(macro, baseDir, roots);
    return { macro, macroFile: loaded.macroFile, baseDir, report };
}
