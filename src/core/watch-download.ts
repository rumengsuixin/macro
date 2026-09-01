// 旁路监听 · 下载捕获:让监听窗口点出来的文件落到**我们自己的目录**,而用户的下载目录零留痕。
//
// 为什么不用 Playwright 那套下载 API:`connectOverCDP` 的下载行为是**浏览器级**的,
// 一改就把用户自己的下载也改了(实测 `Browser.setDownloadBehavior` 带 sessionId 也拦不住,
// 见 verify-download-scope-precise)。这里走 per-target 的 Fetch 拦截,才真正只圈住自己。
//
// 收尾动作固定为 `failRequest(Aborted)`,这是三选一实测出来的唯一正解
// (scripts/verify-download-no-trace):`continueResponse` 会让文件照样落进**用户的下载目录**,
// `fulfillRequest(204)` 更糟 —— 留下一个 `.crdownload` 残骸。用户看见自己没下过的文件就是留痕。
import type { CDPSession } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { logInfo, logError } from './logger';

export interface WatchDownloadConfig {
    /**
     * 要接管的下载地址通配(CDP urlPattern 语法,`*` 匹配任意)。**必填,且不接受 `*`**。
     *
     * 这不是保守起见:命中的每一条请求都会被 `failRequest(Aborted)` 掐掉(那是不留痕的唯一办法),
     * 写成 `*` 就会把监听页自己的 HTML、脚本、接口响应全部掐掉 —— 页面直接白屏,监听也就没了。
     * 所以这里必须填只圈得住下载地址的模式,例如 `*export*`。
     */
    urlPattern: string;
    /** 字节存到哪个目录(懒建) */
    dir: string;
}

/** 捕获到一个文件时的回调信息 */
export interface WatchDownloadInfo {
    at: string;
    url: string;
    file: string;
    bytes: number;
}

/** `Fetch.requestPaused` 事件里我们用得上的那几个字段 */
interface FetchPausedEvent {
    requestId: string;
    request?: { url?: string };
    responseHeaders?: Array<{ name: string; value: string }>;
}

/**
 * 决定捕获到的下载存成什么文件名:优先 `Content-Disposition` 里的 filename,
 * 其次 URL 末段,都没有就用时间戳兜底。
 * 一律消毒成纯文件名 —— 服务端给的名字是不可信输入,`../` 能把文件写到目录外面去。
 */
function pickDownloadName(e: FetchPausedEvent): string {
    const headers = e.responseHeaders || [];
    const cd = headers.find((h) => h.name.toLowerCase() === 'content-disposition')?.value || '';
    // RFC 5987 的 filename*=UTF-8''xxx 优先(中文名常走这个),其次普通 filename=
    const star = /filename\*\s*=\s*[^']*''([^;]+)/i.exec(cd);
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd);
    let name = '';
    if (star) {
        try {
            name = decodeURIComponent(star[1].trim());
        } catch {
            name = star[1].trim();
        }
    } else if (plain) {
        name = plain[1].trim();
    }
    if (!name) {
        try {
            name = decodeURIComponent(new URL(e.request?.url || '').pathname.split('/').pop() || '');
        } catch {
            name = '';
        }
    }
    // 先把分隔符换掉再取 basename,`..` 这类相对路径片段就无处落脚;
    // 再清掉 Windows 文件名非法字符与控制字符(连字符、空格是合法的,别顺手删掉)。
    name = path
        .basename(name.replace(/[\\/]/g, '_'))
        .replace(/[<>:"|?*]/g, '_')
        // 控制字符逐字过滤而不用正则:把控制字符写进正则字面量既难读、又极易被工具链改坏
        .split('')
        .map((ch) => ((ch.codePointAt(0) ?? 0) < 0x20 ? '_' : ch))
        .join('')
        .trim();
    return name || `download-${Date.now()}.bin`;
}

/** 同名文件不覆盖:加 -1、-2 …(监听是长跑任务,同一个导出名会反复出现) */
function uniqueDownloadPath(dir: string, name: string): string {
    const ext = path.extname(name);
    const base = path.basename(name, ext);
    let candidate = path.join(dir, name);
    for (let i = 1; fs.existsSync(candidate); i++) {
        candidate = path.join(dir, `${base}-${i}${ext}`);
    }
    return candidate;
}

/** 响应阶段拿到字节 → 落盘 → 掐掉这条下载,使浏览器不再把它当下载处理 */
async function onDownloadPaused(
    sess: CDPSession,
    dir: string,
    e: FetchPausedEvent,
    onDownload?: (info: WatchDownloadInfo) => void
): Promise<void> {
    const requestId = e.requestId;
    const url = e.request?.url || '';
    try {
        const body = (await sess.send('Fetch.getResponseBody', { requestId })) as {
            body: string;
            base64Encoded: boolean;
        };
        const buf = Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf-8');
        const file = uniqueDownloadPath(dir, pickDownloadName(e));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, buf);
        logInfo(`旁路监听:已捕获下载 ${path.basename(file)}(${buf.length} 字节)。`);
        onDownload?.({ at: new Date().toISOString(), url, file, bytes: buf.length });
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logError(`旁路监听:捕获下载失败(${url}):${msg}`);
    } finally {
        // 无论成败都要给这条请求一个结局,否则它会一直悬着、页面转圈转到超时。
        await sess.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => undefined);
    }
}

/** 下载捕获的把手。窗口池要靠 `isBusy()` 知道「这扇窗现在不能回收」 */
export interface WatchDownloadCapture {
    /**
     * 还有没有字节没落完盘。
     *
     * 这不是可有可无的状态位:窗口池会在任务两轮之间把窗口降空转甚至关掉,
     * 而下载是**跨轮次**的异步过程 —— 正抓着的时候把窗口 blank 掉,那个文件就残了,
     * 而且残得悄无声息(不报错,只是文件短了一截)。
     */
    isBusy(): boolean;
}

/**
 * 在**某一个 target 的 session** 上开启下载捕获。
 * 只挂在这个 session 上,所以用户在别的标签页下载什么都不经过这里。
 *
 * 返回的把手要留着:窗口一旦被回收重建,它就作废了,必须在新窗口上重新开一次
 * (忘了这件事的表现是「回收之后下载再也抓不到」,而且不报错)。
 */
export async function enableDownloadCapture(
    sess: CDPSession,
    cfg: WatchDownloadConfig,
    onDownload?: (info: WatchDownloadInfo) => void
): Promise<WatchDownloadCapture> {
    // 空模式或 `*` 会把监听页自己的全部响应一并掐掉,等于自杀。宁可不开,也不能开成这样。
    const pattern = (cfg.urlPattern || '').trim();
    if (!pattern || pattern === '*') {
        logError('旁路监听:下载捕获需要一个具体的地址通配(不能为空、也不能是 *),已跳过下载捕获。');
        return { isBusy: () => false };
    }
    // 在飞的捕获数:落盘是异步的,这个计数就是「这扇窗现在能不能被回收」的唯一依据。
    let inflight = 0;
    sess.on('Fetch.requestPaused', (e) => {
        inflight++;
        void onDownloadPaused(sess, cfg.dir, e as FetchPausedEvent, onDownload).finally(() => {
            inflight--;
        });
    });
    await sess.send('Fetch.enable', {
        patterns: [{ urlPattern: pattern, requestStage: 'Response' }],
    });
    logInfo(`旁路监听:已开启下载捕获,文件将存到 ${cfg.dir}(不经过你的下载目录)。`);
    return { isBusy: () => inflight > 0 };
}
