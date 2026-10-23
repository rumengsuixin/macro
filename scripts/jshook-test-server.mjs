// JS Hook 探针专用测试网页服务(零依赖)。
// 页面会调用一个自定义签名函数 window.mySign(内部用 btoa)并 fetch 带签名的请求:
//   - 页面加载时调用一次(验证「开跑即启用」能抓到);
//   - 加载后延时 DELAY_MS 再调用一次,随后插入 #done(验证「中途热开」那一刻之后能不能抓到)。
// 服务端记录页面是否已被访问(pageHits),供自检脚本掐准「页面已打开、延时调用尚未发生」的窗口热更新规则。
//
// 单独启动(手动在应用里验证):node scripts/jshook-test-server.mjs   → http://127.0.0.1:8892/
// 被自检引用:import { startJsHookTestServer } from './jshook-test-server.mjs'(端口 0 = 系统随机分配)
import http from 'node:http';
import { fileURLToPath } from 'node:url';

export const DELAY_MS = 2500;

export async function startJsHookTestServer(port = 0) {
    const state = { pageHits: 0, signedRequests: [] };
    const server = http.createServer((req, res) => {
        if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) {
            state.pageHits += 1;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html><meta charset="utf-8"><title>JS Hook 测试页</title>
<h3>JS Hook 探针测试页</h3><div id="log">加载中…</div>
<script>
(function(){
  var log = document.getElementById('log');
  window.mySign = function(x){ return btoa(x); };
  function call(tag){
    var plain = JSON.stringify({ tag: tag, ts: 1 });
    var sig = window.mySign(plain);
    return fetch('/api/echo?tag=' + tag + '&sign=' + encodeURIComponent(sig), { method: 'POST', body: plain });
  }
  call('onload').then(function(){ log.textContent = '加载时调用完成,${DELAY_MS}ms 后再调用一次…'; });
  setTimeout(function(){
    call('delayed').then(function(){
      log.textContent = '两次调用都已完成';
      var d = document.createElement('div'); d.id = 'done'; d.textContent = '完成'; document.body.appendChild(d);
    });
  }, ${DELAY_MS});
})();
</script>`);
            return;
        }
        if (req.method === 'POST' && req.url.startsWith('/api/echo')) {
            req.on('data', () => {});
            req.on('end', () => {
                state.signedRequests.push(req.url);
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end('ok');
            });
            return;
        }
        res.writeHead(404);
        res.end('not found');
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    return { server, state, url: `http://127.0.0.1:${server.address().port}/` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const { url } = await startJsHookTestServer(8892);
    console.log(`JS Hook 测试页已启动:${url}(Ctrl+C 退出)`);
}
