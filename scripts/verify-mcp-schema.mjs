// 自检:MCP 的宏格式说明表(src/mcp/step-schema.ts)与引擎类型定义(src/core/macro-types.ts)一致。
// 用 TypeScript 编译器读 macro-types.ts,逐个比对:步骤类型集合、每种步骤的字段名 / 是否必填 / 类型、
// 检查种类与 assertOnFail 的可选值、宏顶层字段、通用标记字段。
// 另造一份「给 hover 加了字段」的类型文本,确认比对真能抓到不一致。
// 用法:npm run build && node scripts/verify-mcp-schema.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const schema = require('../dist/mcp/step-schema.js');
const typesText = fs.readFileSync(path.join(root, 'src', 'core', 'macro-types.ts'), 'utf-8');

let failures = 0;
function check(cond, label) {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.log(`  ✗ ${label}`);
    }
}

/** 解析类型文本:interface 成员表 + 字符串字面量联合 + Step 联合里的接口名 */
function parseTypes(text) {
    const sf = ts.createSourceFile('macro-types.ts', text, ts.ScriptTarget.ES2020, true);
    const interfaces = new Map();
    const unions = new Map();
    let stepMembers = [];
    const literalUnion = (node) =>
        ts.isUnionTypeNode(node) && node.types.every((t) => ts.isLiteralTypeNode(t))
            ? node.types.map((t) => t.literal.text)
            : null;
    for (const st of sf.statements) {
        if (ts.isInterfaceDeclaration(st)) {
            interfaces.set(
                st.name.text,
                st.members.filter(ts.isPropertySignature).map((m) => ({
                    name: m.name.getText(sf),
                    optional: !!m.questionToken,
                    type: m.type ? m.type.getText(sf).replace(/\s+/g, ' ') : '',
                }))
            );
        } else if (ts.isTypeAliasDeclaration(st)) {
            const lits = literalUnion(st.type);
            if (lits) {
                unions.set(st.name.text, lits);
            }
            if (st.name.text === 'Step') {
                let t = st.type;
                if (ts.isIntersectionTypeNode(t)) {
                    t = t.types.map((x) => (ts.isParenthesizedTypeNode(x) ? x.type : x)).find(ts.isUnionTypeNode);
                }
                stepMembers = t.types.map((x) => x.getText(sf));
            }
        }
    }
    return { interfaces, unions, stepMembers };
}

/** TS 类型文本 → 说明表里的 kind / enum */
function expectKind(type, unions) {
    if (unions.has(type)) return { kind: 'string', enum: unions.get(type) };
    const map = {
        string: 'string',
        number: 'number',
        boolean: 'boolean',
        'string[]': 'string[]',
        DragPoint: 'point',
        ElementFingerprint: 'object',
        ExtractConfig: 'object',
        'Step[]': 'array',
        'PostProcessSpec[]': 'array',
    };
    return { kind: map[type] ?? `未映射的类型 ${type}` };
}

/** 比对一组字段;返回差异描述 */
function compareFields(where, tsMembers, specFields, unions) {
    const diffs = [];
    const specByName = new Map(specFields.map((f) => [f.name, f]));
    for (const m of tsMembers) {
        const f = specByName.get(m.name);
        if (!f) {
            diffs.push(`${where}:macro-types.ts 有字段 ${m.name},说明表里没有`);
            continue;
        }
        if (f.required !== !m.optional) {
            diffs.push(`${where}.${m.name}:必填性不一致(类型 ${m.optional ? '可选' : '必填'},说明表 ${f.required ? '必填' : '可选'})`);
        }
        const ex = expectKind(m.type, unions);
        if (ex.kind !== f.kind) {
            diffs.push(`${where}.${m.name}:类型不一致(类型 ${m.type} → ${ex.kind},说明表 ${f.kind})`);
        }
        if (ex.enum && JSON.stringify([...ex.enum].sort()) !== JSON.stringify([...(f.enum ?? [])].sort())) {
            diffs.push(`${where}.${m.name}:可选值不一致(类型 ${ex.enum.join('/')},说明表 ${(f.enum ?? []).join('/')})`);
        }
        if (!f.desc || !f.desc.trim()) {
            diffs.push(`${where}.${m.name}:说明表缺说明文字`);
        }
    }
    const tsNames = new Set(tsMembers.map((m) => m.name));
    for (const f of specFields) {
        if (!tsNames.has(f.name)) {
            diffs.push(`${where}:说明表有字段 ${f.name},macro-types.ts 里没有`);
        }
    }
    return diffs;
}

/** 全量比对,返回差异列表(空 = 一致) */
function compare(text) {
    const { interfaces, unions, stepMembers } = parseTypes(text);
    const diffs = [];
    const stepTypes = unions.get('StepType') ?? [];
    const specTypes = schema.STEP_SPECS.map((s) => s.type);
    for (const t of stepTypes) if (!specTypes.includes(t)) diffs.push(`StepType 有 ${t},说明表没有`);
    for (const t of specTypes) if (!stepTypes.includes(t)) diffs.push(`说明表有步骤 ${t},StepType 没有`);

    const seen = new Set();
    for (const iname of stepMembers) {
        const members = interfaces.get(iname);
        if (!members) {
            diffs.push(`Step 联合里的 ${iname} 找不到定义`);
            continue;
        }
        const typeMember = members.find((m) => m.name === 'type');
        const type = typeMember ? typeMember.type.replace(/^'|'$/g, '') : '';
        seen.add(type);
        const spec = schema.stepSpec(type);
        if (!spec) {
            diffs.push(`步骤 ${type}(${iname})说明表里没有`);
            continue;
        }
        diffs.push(...compareFields(`步骤 ${type}`, members.filter((m) => m.name !== 'type'), spec.fields, unions));
    }
    for (const t of specTypes) if (!seen.has(t)) diffs.push(`说明表的步骤 ${t} 不在 Step 联合里`);

    diffs.push(...compareFields('StepFlags', interfaces.get('StepFlags') ?? [], schema.STEP_FLAG_FIELDS, unions));
    diffs.push(...compareFields('Macro', interfaces.get('Macro') ?? [], schema.MACRO_FIELDS, unions));

    const checks = unions.get('AssertCheck') ?? [];
    const sameSet = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    if (!sameSet(checks, schema.ASSERT_CHECKS)) diffs.push(`AssertCheck 可选值不一致:${checks.join('/')}`);
    if (!sameSet(checks, schema.ASSERT_CHECK_SPECS.map((c) => c.check))) diffs.push('assertChecks 说明与 AssertCheck 不一致');
    if (!sameSet(unions.get('AssertOnFail') ?? [], schema.ASSERT_ON_FAIL)) diffs.push('AssertOnFail 可选值不一致');
    return diffs;
}

console.log('① 说明表与 macro-types.ts 一致');
const diffs = compare(typesText);
for (const d of diffs) console.log(`    · ${d}`);
check(diffs.length === 0, `没有差异(发现 ${diffs.length} 处)`);
check(schema.STEP_SPECS.length === 15, `共 15 种步骤(实际 ${schema.STEP_SPECS.length})`);

console.log('② 比对真能抓到不一致');
{
    const hoverAdded = typesText.replace(
        /(export interface HoverStep \{[\s\S]*?selector: string;)/,
        '$1\n    offset?: number;'
    );
    check(hoverAdded !== typesText, '已造出「hover 多一个 offset 字段」的类型文本');
    const d = compare(hoverAdded);
    check(d.some((x) => x.includes('hover') && x.includes('offset')), `报出 hover 缺 offset(${d.join(';')})`);

    const checkAdded = typesText.replace("| 'urlContains';", "| 'urlContains'\n    | 'titleEquals';");
    const d2 = compare(checkAdded);
    check(d2.some((x) => x.includes('AssertCheck')), '报出检查种类多了一个');

    const reqChanged = typesText.replace(/(export interface GotoStep \{\s*type: 'goto';\s*url)(: string;)/, '$1?$2');
    const d3 = compare(reqChanged);
    check(d3.some((x) => x.includes('goto.url') && x.includes('必填性')), '报出 goto.url 必填性变化');
}

console.log('③ macro_schema 返回内容');
{
    const doc = schema.buildSchemaDoc();
    check(Array.isArray(doc.steps) && Array.isArray(doc.assertChecks) && Array.isArray(doc.macro), '含 macro / steps / assertChecks');
    const names = doc.macro.map((f) => f.name);
    check(['assertOnFail', 'baseDir', 'steps'].every((n) => names.includes(n)), '顶层字段含 assertOnFail / baseDir / steps');
    for (const t of ['assert', 'session', 'upload', 'pause']) {
        check(doc.steps.some((s) => s.type === t && s.desc), `含 ${t} 步骤说明`);
    }
}

console.log(failures === 0 ? '\n全部通过。' : `\n失败 ${failures} 项。`);
process.exit(failures === 0 ? 0 : 1);
