// 错误截图不互相覆盖自检:截图原先按秒命名,同一秒内多次回放失败会互相覆盖、只剩最后一张。
// 现为毫秒级戳 + 'wx' 占名 + 撞名补序号。这里让 N 个回放同时启动、在同一处失败(重复几轮),
// 断言每次失败都各自留下一张截图。
//
// 用法:npm run build 后 node scripts/verify-error-screenshot.mjs
//   本机缺 headless_shell 时前置 PLAYWRIGHT_BROWSERS_PATH=<repo>/build/ms-playwright
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';

process.env.MACRO_HEADLESS ??= '1';
const require = createRequire(import.meta.url);
const { MacroRunner } = require('../dist/core/macro-runner.js');
const { defaultProfile } = require('../dist/storage/replay-profile-store.js');

const out = (s) => process.stdout.write(`${s}\n`);
console.log = () => {};
console.error = () => {};

let failed = 0;
function assert(cond, msg) {
    out(`  ${cond ? '✅' : '❌'} ${msg}`);
    if (!cond) {
        failed += 1;
    }
}

// 专用测试页:只有一行字,宏去点一个不存在的按钮,必然失败
const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><title>截图测试页</title><h3>截图测试页</h3>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;
out(`专用测试页:${url}`);

const errorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-shot-'));
const profile = { ...defaultProfile(), stepTimeoutMs: { click: 500 } };
const macro = {
    name: 'shot-test',
    version: 1,
    steps: [
        { type: 'goto', url },
        { type: 'click', selector: '#不存在的按钮' },
    ],
};

const N = 6;
const ROUNDS = 3;
const TOTAL = N * ROUNDS;
out(`\n同时启动 ${N} 个回放、都在同一步失败,重复 ${ROUNDS} 轮`);
const results = [];
for (let r = 0; r < ROUNDS; r++) {
    const batch = await Promise.all(
        Array.from({ length: N }, () =>
            new MacroRunner(errorDir, undefined, undefined, { replayProfile: profile }).run(macro)
        )
    );
    results.push(...batch);
}
server.close();

const shots = results.map((r) => r.error?.screenshot).filter(Boolean);
const files = fs.readdirSync(errorDir).filter((f) => f.endsWith('.png'));
assert(results.every((r) => r.ok === false), `${TOTAL} 个回放都按预期失败`);
assert(shots.length === TOTAL, `${TOTAL} 个回放都返回了截图路径`);
assert(new Set(shots).size === TOTAL, `${TOTAL} 个截图路径各不相同(实际 ${new Set(shots).size} 个)`);
assert(files.length === TOTAL, `目录里确实留下 ${TOTAL} 张截图,没有被覆盖(实际 ${files.length} 张)`);
assert(
    shots.every((p) => fs.existsSync(p) && fs.statSync(p).size > 0),
    '每个返回的路径都对应一张非空图片(没有 0 字节占位残留)'
);
assert(
    files.every((f) => /^error-\d{8}-\d{9}(-\d+)?\.png$/.test(f)),
    '文件名均为 error-年月日-时分秒毫秒[-序号].png'
);
fs.rmSync(errorDir, { recursive: true, force: true });

if (failed > 0) {
    out(`\n❌ 未通过 ${failed} 项`);
    process.exit(1);
}
out('\n✅ 全部通过');
process.exit(0);
