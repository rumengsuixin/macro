// MCP 模式下 stdout 只能输出协议消息。本模块必须是 server.ts 的第一个 import,加载即生效:
//  1. 记下真正的 stdout 写入函数,只通过 protocolStdout 交给 MCP 传输层用;
//  2. 把 process.stdout.write 改成写 stderr —— 引擎 logger 的 console.log、第三方库的任何输出都落到 stderr;
//  3. console 各方法额外把每行交给监听者(运行管理器按次收日志)。
import { Writable } from 'node:stream';
import util from 'node:util';

const realStdoutWrite = process.stdout.write.bind(process.stdout);

/** 唯一能写到真正 stdout 的出口,只给 StdioServerTransport 用 */
export const protocolStdout = new Writable({
    write(chunk: Buffer | string, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
        realStdoutWrite(chunk, (err?: Error | null) => cb(err ?? null));
    },
});

process.stdout.write = ((chunk: unknown, ...rest: unknown[]): boolean =>
    (process.stderr.write as (...a: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;

type LogListener = (line: string) => void;
let listener: LogListener | null = null;

/** 设置日志监听者(运行管理器用它把日志分到对应的运行) */
export function setLogListener(fn: LogListener | null): void {
    listener = fn;
}

function redirect(...args: unknown[]): void {
    const text = util.format(...args);
    process.stderr.write(text + '\n');
    if (listener) {
        for (const line of text.split('\n')) {
            try {
                listener(line);
            } catch {
                /* 监听者出错不能影响日志本身 */
            }
        }
    }
}

console.log = redirect;
console.info = redirect;
console.debug = redirect;
console.warn = redirect;
console.error = redirect;
