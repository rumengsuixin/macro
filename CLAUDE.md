# 项目本地文档记录(索引)

> 本文件是「每次会话都自动加载」的**索引**,不是变更日志——精炼、可秒扫。
> 详情不在此:逐次变更细节 → `git log`;模块状态/待办/历史时间线 → `开发计划.md`;字段/协议速查 → 对应专题文档。

## ⚠️ 维护纪律(改本文件前必读)

- **每条 = 一句话指针**(是什么 + 详情在哪):不写实现细节、验证过程、设计理由、commit 号、字段 schema。
- **禁止 `〔日期 后续〕` 追加式堆叠**:功能演进时改写原条目为「最新事实」,旧细节靠 `git log`。
- **禁止验证痕迹入内**(已验证 / build 通过 / E2E 断言 / commit 哈希)。
- **新增文档只加一行指针**(≤ ~80 字);**同一事实只留一处**。
- **定期体检**:本文件 > ~10K tokens 或任一条 > 2 行,先精简再加新内容(曾膨胀到 190KB)。
- 本纪律同样适用于 `开发计划.md`:条目一句话、只留结论;历史表只记用户可见的 BUG,功能完成不进历史表,细节靠 git。

## 工作铁律

- **修改本项目前必须先 commit**(保存当前状态再改动)。
- 对话用中文;新增本地文档须在下方「文档地图」登记一行指针。

## 架构速览

- **二爪鱼**:可视化网页宏「录制 + 回放 + 数据提取 + 导出 Excel」桌面工具;Node + TypeScript + Electron + Playwright + exceljs,本地 JSON 存储。
- **浏览器三态**:录制 = Electron `<webview>`;回放 = `builtin` 自启 Playwright(带反检测)或 `external` 接管外部浏览器(`core/browser-providers/`:adspower / manual),详见 `外部浏览器接入.html`。
- **旁路监听**:在用户正在用的浏览器里开一扇自己的窗,定时采集并做行级 diff,多任务 + 三态窗口池;入口 `core/passive-watcher.ts`,详见 `旁路监听可行性实测.html` §七 与 `旁路监听扩展设计.html`。
- **提取 4 模式**:`single` / `list` / `list-detail`(含 1:N 展开与 ♻️ 补抓)/ `list-action`(逐项点按钮,含行级与动作级筛选);翻页支持不限页数与追加式加载更多。现状见 `开发计划.md`。
- **请求拦截 9 支路 + JS Hook**:仅回放端生效,配置 `request-rules.json`,运行中热更新;全字段见 `拦截器规则配置手册.html`。
- **字段清洗 / 回放行为档 / 事件钩子 / 后处理器**:均配置驱动(`field-transform.ts` / `replay-profile.json` / `hooks.json` / `post-processors/` 注册表)。
- **安全边界**:Playwright 仅在主进程,渲染进程经 IPC + contextBridge 访问。
- **构建**:纯 tsc 双 tsconfig(主进程 CommonJS + 渲染进程 ESM)+ `scripts/copy-assets.mjs`;入口 `dist/main/main.js`。
- **运行时目录**(自动创建):`macros/` · `exports/` · `errors/` · `downloads/` · `timelines/` · `dumps/` · `watch/` · `resume/`(由 store 懒建,**不进 `ensureDirs()`**,否则只读/满盘时所有回放一起失败)。
- **关键源文件**:`src/core/`(引擎:`macro-runner.ts` 回放 · `extractor.ts` 提取 · `request-rewrite.ts` 拦截纯逻辑 · `watch-*.ts`/`window-pool.ts` 监听 · `ai-executor.ts` AI)· `src/main/`(主进程/IPC/录制注入)· `src/storage/` · `src/renderer/`(UI)。
- **已知限制**:`waitForSelector` 不自动录制;localStorage 注入仅覆盖录制页当前 origin。

## 文档地图(一行一指针)

- `README.md` — 安装/运行/使用步骤、宏 DSL 与提取规则说明
- `开发计划.md` — 模块状态/待办/已知问题时间线(**唯一现状记录**,每次任务后维护)
- `功能开发计划.md` — 欠缺功能路线图(P0/P1/P2 优先级,2026-07-06)
- `自检脚本索引.html` — 全部 `verify-*` / `test-*` 自检脚本各测什么、前置条件、环境变量
- `拦截器规则配置手册.html` — `request-rules.json` 9 支路 + jsHooks 全字段速查
- `配置文件位置总览.html` — 全部运行时配置(统一收于 `dataRoot/config/`)的位置/作用/加载方式/模板来源
- `外部浏览器接入.html` — 接管 AdsPower 等指纹浏览器:配置步骤 · 能力矩阵(仅 `saveBodies` 不可用)
- `旁路监听可行性实测.html` — 「用户无感下额外监听某页」实测结论/拓扑/落地改动 + §七 已落地实现与踩坑
- `旁路监听扩展设计.html` — 多任务/三态窗口池/差分深度设计稿,分 8 步(第 0~5 步已落地)
- `YouTube上传流程分析.html` — YouTube Studio 上传三阶段逆向(frontendUploadId↔scottyResourceId 绑定)
- `YouTube重发链路对比分析.html` — 「录A自动补传B」原请求↔重发请求逐维度差异
- `YouTube视频编辑流程分析.html` — video_editor 编辑链路逆向(轮询处理状态收敛,feedback 失灵)
- `YouTube剪辑另存为新视频流程分析.html` — `edit_video_as_new` 链路逆向,附离线自足所需原文(纯接口分析)
- `YouTube视频生命周期与转码存储.html` — 上传分析姊妹篇:转码/存储/CDN 三层模型,结论标证据级
- `黑盒逆向分析方法论.html` — 从网络边界逆推内部逻辑的 8 步通用方法论
- `xlsxIntgration融合设计.html` — 与外部 Python 银行整合项目的融合评估(仅设计)
- `优化分析清单.html` — 2026-10-23 全仓只读分析的待办(真毛病/性能/无用代码/重复/结构),临时记录、未改代码
- `MCP服务设计.html` — 给外部 AI agent 用的 MCP 服务(跑宏/查进度/暂停接手/取结果)设计稿
- `打包指南.md` — Win/Mac 安装包打包(本地 + GitHub Actions `build-win.yml` / `build-mac.yml`)
- `examples/` — 演示宏 `demo-macro.json` / `demo-list-action.json` / 验收示例 `demo-acceptance.json` · `demo-two-sessions.json` + `request-rules.example.json`
- `macros/1epin*.json` — 1epin.com 三条成品线(订单/付款/Pin 码),状态与边界见 `开发计划.md`「业务宏库」
- `assets/icon.{png,ico,icns}` — 应用图标,由 `scripts/make-icon.mjs` 纯 Node 生成
- **运行时配置**(统一收于 `dataRoot/config/`,gitignore,首次运行自动生成;位置速查见 `配置文件位置总览.html`):`ai-config.json` · `browser-config.json` · `request-rules.json` · `bank-integrate.json` · `merge-config.json` · `replay-profile.json` · `watch-tasks.json` · `hooks.json` · `<宏名>.captures.json`(选择器上下文旁车)

## 关键命令

- `npm install` — 装依赖(postinstall 自动下 Playwright Chromium)
- `npm run build` — 编译 TS + 拷静态资源到 dist
- `npm run dev` / `npm start` — 启动桌面程序(`scripts/start.mjs` 自动剥离 `ELECTRON_RUN_AS_NODE`)
- `npm run dist` / `dist:mac` — 打 Win / Mac 安装包
- `node scripts/watch-demo-server.mjs` — 旁路监听陪练页 `http://127.0.0.1:8891/`(数据会变的假订单页)
- `node scripts/run-macro.mjs <宏.json> [--headless] [--report 文件]` — 命令行回放,退出码 0 通过 / 1 失败;验收陪练页 `node scripts/acceptance-demo-server.mjs`(8894)
- 自检:`npm test`(build + 本机不联网能跑的全部)/ `npm run test:unit`(纯逻辑);分组登记在 `scripts/run-tests.mjs`,逐个说明见 `自检脚本索引.html`

## 对接要点(稳定事实)

- **AI 双后端**:`runtime`(默认,HTTP 连 mcp-agent-runtime `http://127.0.0.1:8080`,**写 IPv4 字面量**;规格在 runtime 域包,改提示词须 rebuild 镜像,无会话续接)/ `openclaw`(存量可回滚,WS 连 Gateway `ws://127.0.0.1:18799`)。
- **银行整合**:侧栏「🧰 独立工具」spawn 外部 `xlsxIntgration` 打包 exe,配置 `bank-integrate.json`(打包时按平台预置模板 `config-templates/`)。
- **登录态复用**:`browser-config.json` 三开关(持久 profile / 注入 cookie / 注入 localStorage)默认关,`useSystemChrome` 默认开;external 模式下全部跳过。
- **后处理器**:`post-processors/index.ts` 注册表,新 handler 自注册 + `index.ts` 末尾 `import` 即上架;输出文件名统一走 `template-util.ts` 的 `renderFileNameTemplate`。
