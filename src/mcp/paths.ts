// 路径限制:宏文件、baseDir、上传文件都必须落在 allowedRoots 之内。
// 先解析成真实路径(防符号链接 / .. 绕出去),再按相对路径判断(防跨盘符);Windows 下不区分大小写。
import fs from 'node:fs';
import path from 'node:path';

const caseInsensitive = process.platform === 'win32';

/** 取真实路径;路径还不存在时,对最近一个存在的上级取真实路径再拼回剩余部分 */
export function realResolve(p: string): string {
    const abs = path.resolve(p);
    let cur = abs;
    const rest: string[] = [];
    for (;;) {
        try {
            const real = fs.realpathSync.native(cur);
            return rest.length ? path.join(real, ...rest.reverse()) : real;
        } catch {
            const parent = path.dirname(cur);
            if (parent === cur) {
                return abs; // 盘符都不存在,原样返回
            }
            rest.push(path.basename(cur));
            cur = parent;
        }
    }
}

/** child 是否在 root 之内(含 root 本身);两者都应是 realResolve 过的绝对路径 */
export function isInside(child: string, root: string): boolean {
    const a = caseInsensitive ? child.toLowerCase() : child;
    const b = caseInsensitive ? root.toLowerCase() : root;
    const rel = path.relative(b, a);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 检查路径是否在允许目录内。通过返回解析后的真实路径;不通过返回 { error } 中文原因。
 * label 用于报错时说清是哪个参数。
 */
export function checkAllowed(
    p: string,
    roots: string[],
    label: string
): { path: string; error?: undefined } | { path?: undefined; error: string } {
    const real = realResolve(p);
    if (roots.some((r) => isInside(real, r))) {
        return { path: real };
    }
    return {
        error: `${label}「${p}」不在允许的目录内(实际位置 ${real});允许的目录:${roots.join(' ; ')}。`,
    };
}
