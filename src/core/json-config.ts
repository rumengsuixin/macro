// 通用 JSON 配置加载骨架:抽取项目里多个 loader 手搓的同一副套路——
// 「existsSync 不存在→写模板 / 存在→readFileSync+normalize / 坏 JSON→fallback」,写模板与读取失败均不致命。
// 纯 node:fs,无 Electron 依赖;主进程侧(storage/core loader)复用,保证行为与老配置一字不差。
//
// 防丢数据两道:写盘一律 writeFileAtomic(写到一半中断原文件仍完整);读到坏文件先 backupBrokenConfig
// 原样留档再回退默认——否则用户随后在界面上保存一次(读出默认 → 改一项 → 整份写回)原内容就永久没了。
import fs from 'node:fs';
import path from 'node:path';
import { logError } from './logger';
import { fileStamp } from './timeline-recorder';

/** rename 被短暂占用(杀毒/编辑器/索引服务)时会报的错误码,稍等重试即可 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function renameWithRetry(from: string, to: string): void {
    for (let attempt = 0; ; attempt++) {
        try {
            fs.renameSync(from, to);
            return;
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (attempt >= 4 || !code || !RENAME_RETRY_CODES.has(code)) {
                throw err;
            }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // 同步小睡 50ms
        }
    }
}

/**
 * 原子写文件:先完整写进同目录临时文件并刷盘,再 rename 顶替原文件。
 * 同盘 rename 一步完成,写到一半崩溃/断电时原文件仍是完整旧版。
 * 失败则清掉临时文件并抛出——宁可这次没保存上,也不把原文件写成半截。
 */
export function writeFileAtomic(filePath: string, content: string): void {
    // 固定名:万一写到一半进程被杀,残留的 .tmp 下次保存直接覆盖,不会越攒越多
    const tmp = `${filePath}.tmp`;
    try {
        const fd = fs.openSync(tmp, 'w');
        try {
            fs.writeFileSync(fd, content, 'utf-8');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        renameWithRetry(tmp, filePath);
    } catch (err) {
        try {
            fs.rmSync(tmp, { force: true });
        } catch {
            /* 清理失败不掩盖原错误 */
        }
        throw err;
    }
}

/** 本进程已报过错的坏文件(路径 + 内容):面板刷新 / 每次回放都会读,同一份坏内容只报一次 */
const reportedBroken = new Set<string>();

/**
 * 配置文件读坏时原样留档为同目录 `<名>.broken-<时间戳>.json` 并在日志区报错,返回留档路径。
 * 同样内容已有留档则不重复存(重启后再读也不会攒出一堆一样的备份)。
 * 文件读不出(被占用/无权限)时返回 null——没有内容可留档。
 */
export function backupBrokenConfig(filePath: string, err: unknown): string | null {
    let content: Buffer;
    try {
        content = fs.readFileSync(filePath);
    } catch {
        return null;
    }
    const dir = path.dirname(filePath);
    const name = path.basename(filePath, '.json');
    const prefix = `${name}.broken-`;
    const reason = (err as Error)?.message ?? String(err);
    const reportKey = `${filePath}\n${content.toString('base64')}`;

    let dest: string | null = null;
    try {
        for (const f of fs.readdirSync(dir)) {
            if (f.startsWith(prefix) && f.endsWith('.json') && fs.readFileSync(path.join(dir, f)).equals(content)) {
                dest = path.join(dir, f);
                break;
            }
        }
    } catch {
        /* 列目录失败就当没留过档,下面照常存一份 */
    }
    if (!dest) {
        const target = path.join(dir, `${prefix}${fileStamp()}.json`);
        try {
            fs.writeFileSync(target, content);
            dest = target;
        } catch (e) {
            logError(
                `配置文件 ${path.basename(filePath)} 格式有误(${reason}),且自动备份失败(${(e as Error).message})。` +
                    '请先手动备份该文件再在界面上保存,否则会被默认内容覆盖。'
            );
            return null;
        }
    }
    if (!reportedBroken.has(reportKey)) {
        reportedBroken.add(reportKey);
        logError(
            `配置文件 ${path.basename(filePath)} 格式有误(${reason}),本次按默认值使用。` +
                `原内容已原样备份到 ${dest};修好原文件后重新打开即可恢复。` +
                '注意:修好之前在界面上保存,会用默认内容覆盖原文件(备份不受影响)。'
        );
    }
    return dest;
}

/** 一份 JSON 配置的加载规格 */
export interface JsonConfigSpec<T> {
    /** 配置文件绝对路径(dataRoot/<name>.json) */
    filePath: string;
    /** 代码内联模板(首次不存在且无平台模板时写入并返回) */
    buildTemplate: () => T;
    /** 逐字段归一/校验:把任意 raw 收敛为合法 T */
    normalize: (raw: unknown) => T;
    /** 坏 JSON / 读失败时的兜底值(通常 = 现有行为) */
    fallback: T;
    /** 可选平台预置模板路径;提供且可读时优先作首次生成内容(照 bank-integrate) */
    templatePath?: string;
    /** 读平台模板文件(自定义解析/占位符展开);返回 null 表示不可用、回退 buildTemplate */
    loadTemplateFile?: (templatePath: string) => T | null;
}

/**
 * 加载一份 JSON 配置。
 * - 不存在:优先平台模板(templatePath+loadTemplateFile),否则写内联模板,再返回它;写失败不致命。
 * - 存在:JSON.parse 后交 normalize 归一。
 * - 坏 JSON / 任意异常:先原样留档并报错,再返回 fallback,永不抛、不阻断启动。
 */
export function loadJsonConfig<T>(spec: JsonConfigSpec<T>): T {
    const { filePath, buildTemplate, normalize, fallback, templatePath, loadTemplateFile } = spec;
    try {
        if (!fs.existsSync(filePath)) {
            const generated =
                (templatePath && loadTemplateFile ? loadTemplateFile(templatePath) : null) ??
                buildTemplate();
            try {
                fs.mkdirSync(path.dirname(filePath), { recursive: true }); // 先建 config/ 目录再写模板
                fs.writeFileSync(filePath, JSON.stringify(generated, null, 4), 'utf-8');
            } catch {
                /* 只读目录等写失败不致命 */
            }
            return generated;
        }
        const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        return normalize(raw);
    } catch (err) {
        if (fs.existsSync(filePath)) {
            backupBrokenConfig(filePath, err);
        }
        return fallback;
    }
}

/** 保存一份 JSON 配置(4 空格缩进,原子写回) */
export function saveJsonConfig<T>(filePath: string, config: T): void {
    writeFileAtomic(filePath, JSON.stringify(config, null, 4));
}
