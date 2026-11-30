// 「网页功能自动验收」陪练页(零依赖)。给 hover / drag / assert / session 四种步骤当靶子:
//   /          看板页:悬停「更多」才出菜单(菜单挂在 body 下的浮层里)、点菜单项加卡片、
//                      把卡片拖到「已完成」栏(HTML5 原生拖放)、在框选区里拖出一个范围(只在 mousemove 里算范围,
//                      只有按下/松开两个点的拖动算不出来)、上传区(隐藏的 file input + 「选择文件」按钮,
//                      选完列出文件名和大小)
//   /login?user=xx      以某个账号登录(写 cookie + localStorage),跳到 /tasks
//   /tasks              审批页:发起人发起申请,审批人批准,双方都能看到状态(状态存在服务器内存里)
//
// 单独启动:node scripts/acceptance-demo-server.mjs  → http://127.0.0.1:8894/
// 被自检引用:import { startAcceptanceDemoServer } from './acceptance-demo-server.mjs'(端口 0 = 随机)
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const boardPage = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>验收陪练 · 看板</title>
<style>
  body { font-family: system-ui, "Microsoft YaHei", sans-serif; margin: 24px; }
  .bar { display: flex; gap: 12px; align-items: center; margin-bottom: 16px; }
  .more { padding: 6px 14px; border: 1px solid #888; border-radius: 6px; background: #f5f5f5; cursor: pointer; }
  .menu { position: absolute; background: #fff; border: 1px solid #aaa; box-shadow: 0 4px 12px rgba(0,0,0,.15);
          padding: 4px 0; min-width: 140px; }
  .menu[hidden] { display: none; }
  .menu-item { padding: 6px 14px; cursor: pointer; }
  .menu-item:hover { background: #e8f0ff; }
  .cols { display: flex; gap: 16px; }
  .col { width: 220px; min-height: 160px; border: 2px dashed #bbb; border-radius: 8px; padding: 8px; }
  .col.over { border-color: #2a7; background: #effaf3; }
  .card { padding: 8px; margin: 6px 0; background: #fffbe6; border: 1px solid #e0c060; border-radius: 6px; cursor: grab; }
  .select-area { position: relative; width: 400px; height: 200px; margin-top: 20px; border: 1px solid #666;
                 background: repeating-linear-gradient(45deg,#fafafa,#fafafa 10px,#f0f0f0 10px,#f0f0f0 20px); user-select: none; }
  .rubber { position: absolute; border: 1px solid #36f; background: rgba(51,102,255,.15); pointer-events: none; }
</style></head><body>
<h2 data-test="title">  验收陪练 · 看板  </h2>
<div class="bar">
  <button class="more" data-test="more-btn">更多 ▾</button>
  <span data-test="status">尚未操作</span>
</div>
<div class="cols">
  <div class="col" data-test="col-todo" data-col="todo"><b>待办</b></div>
  <div class="col" data-test="col-done" data-col="done"><b>已完成</b></div>
</div>
<div class="select-area" data-test="select-area"></div>
<p data-test="select-info">还没框选</p>
<div class="upload">
  <input type="file" multiple hidden data-test="file-input">
  <button data-test="pick-file">选择文件</button>
  <ul data-test="file-list"></ul>
</div>
<script>
  // ---- 上传区:文件输入框是隐藏的,点「选择文件」按钮由脚本 input.click() 弹出选文件框;选完列出文件名和大小
  const fileInput = document.querySelector('[data-test="file-input"]');
  const fileList = document.querySelector('[data-test="file-list"]');
  document.querySelector('[data-test="pick-file"]').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    fileList.innerHTML = '';
    for (const f of fileInput.files) {
      const li = document.createElement('li');
      li.setAttribute('data-test', 'file-item');
      li.innerHTML = '<span data-test="file-name"></span> · <span data-test="file-size"></span>';
      li.querySelector('[data-test="file-name"]').textContent = f.name;
      const size = li.querySelector('[data-test="file-size"]');
      size.textContent = f.size + ' 字节';
      size.setAttribute('data-bytes', String(f.size));
      fileList.appendChild(li);
    }
  });

  // ---- 悬停菜单:鼠标移到「更多」上 300ms 后才出现;菜单挂在 body 下(不是按钮的子元素)
  const btn = document.querySelector('[data-test="more-btn"]');
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.hidden = true;
  menu.setAttribute('data-test', 'more-menu');
  menu.innerHTML = '<div class="menu-item" data-test="menu-add">添加卡片</div>' +
                   '<div class="menu-item" data-test="menu-clear">清空待办</div>';
  document.body.appendChild(menu);
  let showTimer = 0, hideTimer = 0;
  const show = () => { clearTimeout(hideTimer); showTimer = setTimeout(() => {
      const r = btn.getBoundingClientRect();
      menu.style.left = (r.left + window.scrollX) + 'px';
      menu.style.top = (r.bottom + window.scrollY + 2) + 'px';
      menu.hidden = false; }, 300); };
  const hide = () => { clearTimeout(showTimer); hideTimer = setTimeout(() => { menu.hidden = true; }, 250); };
  btn.addEventListener('mouseenter', show);
  btn.addEventListener('mouseleave', hide);
  menu.addEventListener('mouseenter', () => clearTimeout(hideTimer));
  menu.addEventListener('mouseleave', hide);

  // ---- 卡片:点菜单项加一张;卡片可原生拖放到另一栏
  const todo = document.querySelector('[data-test="col-todo"]');
  const status = document.querySelector('[data-test="status"]');
  let seq = 0;
  menu.querySelector('[data-test="menu-add"]').addEventListener('click', () => {
    seq += 1;
    const c = document.createElement('div');
    c.className = 'card';
    c.draggable = true;
    c.id = 'card-' + seq;
    c.setAttribute('data-test', 'card');
    c.setAttribute('data-state', 'todo');
    c.textContent = '任务 ' + seq;
    c.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', c.id); });
    todo.appendChild(c);
    menu.hidden = true;
    status.textContent = '已添加 任务 ' + seq;
  });
  menu.querySelector('[data-test="menu-clear"]').addEventListener('click', () => {
    todo.querySelectorAll('.card').forEach((c) => c.remove());
    menu.hidden = true;
    status.textContent = '已清空待办';
  });
  document.querySelectorAll('.col').forEach((col) => {
    col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('over'); });
    col.addEventListener('dragleave', () => col.classList.remove('over'));
    col.addEventListener('drop', (e) => {
      e.preventDefault();
      col.classList.remove('over');
      const c = document.getElementById(e.dataTransfer.getData('text/plain'));
      if (!c) return;
      col.appendChild(c);
      c.setAttribute('data-state', col.dataset.col);
      status.textContent = c.textContent + ' 已移到「' + col.querySelector('b').textContent + '」';
    });
  });

  // ---- 框选区:范围只在 mousemove 里累计(按下/松开两点式的拖动算不出范围)
  const area = document.querySelector('[data-test="select-area"]');
  const info = document.querySelector('[data-test="select-info"]');
  let start = null, moves = 0, rect = null, rubber = null;
  area.addEventListener('mousedown', (e) => {
    const r = area.getBoundingClientRect();
    start = { x: e.clientX - r.left, y: e.clientY - r.top };
    moves = 0; rect = null;
    rubber && rubber.remove();
    rubber = document.createElement('div'); rubber.className = 'rubber'; area.appendChild(rubber);
  });
  window.addEventListener('mousemove', (e) => {
    if (!start) return;
    const r = area.getBoundingClientRect();
    const x = Math.max(0, Math.min(r.width, e.clientX - r.left));
    const y = Math.max(0, Math.min(r.height, e.clientY - r.top));
    moves += 1;
    rect = { x: Math.min(start.x, x), y: Math.min(start.y, y), w: Math.abs(x - start.x), h: Math.abs(y - start.y) };
    Object.assign(rubber.style, { left: rect.x + 'px', top: rect.y + 'px', width: rect.w + 'px', height: rect.h + 'px' });
  });
  window.addEventListener('mouseup', () => {
    if (!start) return;
    start = null;
    if (!rect || rect.w < 2 || rect.h < 2) { info.textContent = '框选失败:没有拖出范围'; info.dataset.size = ''; return; }
    const size = Math.round(rect.w) + 'x' + Math.round(rect.h);
    info.textContent = '已框选 ' + size + '(移动 ' + moves + ' 次)';
    info.dataset.size = size;
  });
</script></body></html>`;

// ---- 审批流:服务器内存里的申请单
let tasks = [];
let taskSeq = 0;

function userOf(req) {
    const m = /(?:^|;\s*)user=([^;]+)/.exec(req.headers.cookie || '');
    return m ? decodeURIComponent(m[1]) : '';
}

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function tasksPage(user) {
    const rows = tasks
        .map(
            (t) => `<tr data-test="task" data-id="${t.id}">
  <td>#${t.id}</td><td data-test="task-owner">${esc(t.owner)}</td>
  <td data-test="task-status" data-status="${t.status}">${t.status === 'approved' ? '已批准(' + esc(t.approver) + ')' : '待审批'}</td>
  <td>${t.status === 'pending' && user && user !== t.owner ? `<button data-test="approve" data-id="${t.id}">批准</button>` : ''}</td>
</tr>`
        )
        .join('');
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>验收陪练 · 审批</title>
<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;margin:24px} td{padding:4px 10px;border-bottom:1px solid #ddd}</style>
</head><body>
<p>当前用户(cookie):<b data-test="whoami">${user ? esc(user) : '未登录'}</b></p>
<p>当前用户(localStorage):<b data-test="whoami-ls"></b></p>
<button data-test="create">发起申请</button>
<table><tbody data-test="task-list">${rows}</tbody></table>
<script>
  document.querySelector('[data-test="whoami-ls"]').textContent = localStorage.getItem('who') || '无';
  document.querySelector('[data-test="create"]').addEventListener('click', async () => {
    await fetch('/api/tasks', { method: 'POST' }); location.reload();
  });
  document.querySelectorAll('[data-test="approve"]').forEach((b) => b.addEventListener('click', async () => {
    await fetch('/api/tasks/' + b.dataset.id + '/approve', { method: 'POST' }); location.reload();
  }));
</script></body></html>`;
}

function loginPage(user) {
    return `<!doctype html><meta charset="utf-8"><title>登录中</title>
<script>localStorage.setItem('who', ${JSON.stringify(user)}); location.replace('/tasks');</script>`;
}

/** 启动陪练页;port=0 用随机端口。返回 { url, port, close, reset } */
export async function startAcceptanceDemoServer(port = 0) {
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const html = (code, body, headers = {}) => {
            res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', ...headers });
            res.end(body);
        };
        if (req.method === 'GET' && u.pathname === '/') {
            return html(200, boardPage);
        }
        if (req.method === 'GET' && u.pathname === '/login') {
            const user = (u.searchParams.get('user') || '').trim();
            if (!user) {
                return html(400, '缺少 user 参数');
            }
            return html(200, loginPage(user), { 'set-cookie': `user=${encodeURIComponent(user)}; Path=/` });
        }
        if (req.method === 'GET' && u.pathname === '/tasks') {
            return html(200, tasksPage(userOf(req)));
        }
        if (req.method === 'POST' && u.pathname === '/api/tasks') {
            const user = userOf(req);
            if (!user) {
                return html(401, '未登录');
            }
            taskSeq += 1;
            tasks.push({ id: taskSeq, owner: user, status: 'pending', approver: '' });
            return html(200, 'ok');
        }
        const m = /^\/api\/tasks\/(\d+)\/approve$/.exec(u.pathname);
        if (req.method === 'POST' && m) {
            const user = userOf(req);
            const t = tasks.find((x) => x.id === Number(m[1]));
            if (!user || !t || t.owner === user) {
                return html(403, '不能批准');
            }
            t.status = 'approved';
            t.approver = user;
            return html(200, 'ok');
        }
        html(404, 'not found');
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    const realPort = server.address().port;
    return {
        port: realPort,
        url: `http://127.0.0.1:${realPort}`,
        /** 清空审批单(自检多轮之间用) */
        reset() {
            tasks = [];
            taskSeq = 0;
        },
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const port = Number(process.argv[2]) || 8894;
    const s = await startAcceptanceDemoServer(port);
    console.log(`验收陪练页已启动:${s.url}/  (审批页 ${s.url}/login?user=alice)`);
}
