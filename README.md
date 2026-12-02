# 二爪鱼

一个本地运行的「可视化网页宏录制 + 回放 + 数据提取 + 导出 Excel」桌面工具,类似八爪鱼采集器的极简版。名字取自「鱼 + 两只爪子」——专注**爪取**网页数据。

- 在**内置浏览器**里浏览网页并**录制**操作(点击 / 输入 / 按键 / 滚动)
- 录制结果保存为 **JSON 宏(DSL)**,不保存 JS 代码
- 用 **Playwright** 回放宏,并按规则**提取数据**
- 一键**导出 Excel(xlsx)**

## 技术栈

- Node.js + TypeScript
- Electron(桌面端 + 内置浏览器 `<webview>`)
- Playwright(宏回放 + 数据提取)
- exceljs(Excel 导出)
- 本地 JSON 文件存储(不使用数据库)

## 架构说明

录制与回放使用两套浏览器,职责分离:

| 环节 | 引擎 | 说明 |
| -- | -- | -- |
| 浏览 + 录制 | Electron `<webview>`(内置 Chromium) | 真正内嵌在窗口里,用户可见可交互 |
| 回放 + 提取 | Playwright(独立 Chromium) | 与「回放用 Playwright 启动浏览器」一致 |

两套都是 Chromium,生成的 CSS / XPath 选择器通用,录制出的宏可直接被 Playwright 回放。
Playwright 对象只存在于 Electron 主进程,**不会暴露给渲染进程**,主进程与渲染进程通过 IPC 通信。

## 目录结构

```
macro/
  package.json
  tsconfig.json                # 主进程 / core / storage / preload → CommonJS
  tsconfig.renderer.json       # 渲染进程 → ESM
  scripts/copy-assets.mjs      # 构建时拷贝 html 到 dist
  src/
    main/
      main.ts                  # 主进程入口:窗口、IPC、持有 Playwright 回放
      preload.ts               # contextBridge 暴露 window.electronAPI
      webview-preload.ts       # 注入内置浏览器页面的录制器
    renderer/
      index.html               # UI 界面
      renderer.ts              # UI 逻辑、收集步骤、调用 electronAPI
    core/
      macro-types.ts           # 宏 DSL 的 TS 类型定义
      selector-generator.ts    # generateSelector(element) 稳定选择器生成
      macro-runner.ts          # MacroRunner 回放引擎
      extractor.ts             # extract(page, config) 数据提取
      excel-exporter.ts        # exportToExcel(rows, path) 导出 Excel
      logger.ts                # 中文日志
    storage/
      macro-store.ts           # 宏 JSON 的保存 / 加载
  examples/demo-macro.json     # 演示宏(books.toscrape.com)
  macros/   exports/   errors/ # 运行时自动创建
```

## 环境要求

- Windows 10/11(也可在 macOS / Linux 运行)
- Node.js ≥ 18(推荐 20 / 22)
- 首次安装会自动下载 Playwright 的 Chromium,需要网络

## 安装

```bash
npm install
```

> `npm install` 会自动执行 `postinstall`,下载 Playwright 所需的 Chromium。
> 若下载失败,可单独重试:`npx playwright install chromium`

## 运行

```bash
npm run dev      # 先编译再启动(开发常用)
```

其他命令:

```bash
npm run build    # 仅编译 TypeScript 并拷贝静态资源到 dist/
npm start        # 直接用已编译产物启动(需先 build)
```

## 使用步骤

1. `npm run dev` 启动桌面程序。
2. 在地址栏输入网址(默认已填 `https://books.toscrape.com/`),点击「打开网页」。
3. 点击「**开始录制**」(会自动把当前页面作为第一步 `goto` 记录)。
4. 在内置浏览器中点击、输入、按回车、滚动 —— 右侧「录制步骤」会实时显示。
5. 点击「**停止录制**」。
6. (可选)在右侧「提取规则」编辑 `extract` 的 JSON(默认已填演示规则);也可用下方「**AI 提取**」自动生成(见下节)。
7. 点击「**保存宏**」,选择路径写出 JSON 文件。
8. 点击「**加载宏**」可重新载入宏(默认定位到 `examples/` 目录,可直接选 `demo-macro.json`)。
9. 点击「**运行宏**」,会弹出 Playwright 浏览器执行步骤,日志区显示「第 N/总 步」。
10. 运行成功后点击「**导出 Excel**」,文件保存到 `exports/result-{时间戳}.xlsx`,日志区显示路径。

## 宏 DSL 格式

```json
{
    "name": "demo-task",
    "version": 1,
    "steps": [
        { "type": "goto", "url": "https://example.com" },
        { "type": "fill", "selector": "input[name='keyword']", "value": "iphone" },
        { "type": "click", "selector": "button[type='submit']" },
        { "type": "waitForSelector", "selector": ".product-item" }
    ],
    "extract": {
        "mode": "list",
        "listSelector": ".product-item",
        "fields": [
            { "name": "title", "selector": ".title", "type": "text" },
            { "name": "price", "selector": ".price", "type": "text" },
            { "name": "link", "selector": "a", "type": "attr", "attr": "href" }
        ]
    }
}
```

### 步骤类型(steps)

| type | 字段 | 说明 |
| -- | -- | -- |
| `goto` | `url` | 打开网址 |
| `click` | `selector` | 点击元素 |
| `fill` | `selector`, `value` | 输入文本 |
| `press` | `key`, `selector?` | 按键(如 `Enter`);无 selector 则全局按键 |
| `scroll` | `x`, `y` | 滚动到窗口坐标 |
| `waitForSelector` | `selector`, `timeout?` | 等待元素出现 |
| `pause` | `reason?`, `timeout?` | 人工介入暂停:回放停住等用户在浏览器里手动操作后点「继续」 |
| `hover` | `selector`, `duration?`, `timeout?` | 悬停:鼠标移到元素上停住 `duration` 毫秒(缺省 500),让悬停菜单显示 |
| `drag` | `selector`, `target?`, `from?`, `to?`, `steps?` | 拖动:元素 A→元素 B,或在元素内从 `from` 拖到 `to`(坐标相对元素左上角),分 `steps` 步移动(缺省 20) |
| `assert` | `check`, `selector?`, `value?`, … | 检查:不满足就判这次回放失败,详见下方「网页功能自动验收」 |
| `session` | `name`, `url?` | 切换会话:之后的步骤在名为 `name` 的独立会话(各自的 cookie / localStorage)里执行 |
| `upload` | `files`, `selector?`, `trigger?`, `timeout?` | 上传文件:`selector` 指向 `<input type="file">`(隐藏的也行)直接设文件;或给 `trigger`,点它弹出选文件框后交给框。相对路径按宏的 `baseDir` 解析 |

### 网页功能自动验收(hover / drag / assert / session / upload)

这几种步骤录制端不会自动录下,在步骤列表里**右键任意步骤 →「在此后添加悬停 / 拖动 / 检查 / 切换会话…」**手工添加,已有的右键 →「修改此步骤」;选择器框旁的 🎯 可直接在页面上点选(优先生成 `data-testid / data-test / data-qa …` 这类 `[data-*="…"]` 选择器)。选择器写法与其它步骤相同:CSS、`xpath=…`、Playwright 写法都行。

**检查(assert)** 的 `check` 取值:

| check | 要填 | 含义 |
| -- | -- | -- |
| `exists` / `notExists` | `selector` | 元素存在 / 不存在(缺省只算看得见的,`visibleOnly:false` 则在 DOM 里就算) |
| `textEquals` / `textContains` | `selector`, `value` | 元素文字等于 / 包含(两边都去掉首尾空白;输入框取 value) |
| `textMatches` | `selector`, `value`, `flags?` | 元素文字匹配正则 |
| `attrEquals` | `selector`, `attr`, `value` | 元素属性等于某值 |
| `count` | `selector`, `count` | 符合条件的元素个数等于 N |
| `urlContains` | `value` | 当前网址包含某段 |

- **超时**:超时内每 200 毫秒查一次,满足就过;`timeout` 单独设,缺省取回放档 `stepTimeoutMs.assert`,再缺省 5000 毫秒。
- **失败处置**:缺省停下回放;宏顶层 `"assertOnFail": "continue"` 改为记录失败继续跑;单步 `onFail` 优先。检查不受回放档出错策略(跳过/重试)影响。
- **报告**:失败时截图存 `errors/assert-fail-*.png`;回放结果带 `verdict`(`pass` / `fail`)和 `assertions`(每条的第几步、期望、实际、截图)。有检查失败即 `fail`,哪怕回放跑完了。
- **上传**:`files` 写一个或多个路径;绝对路径照用,相对路径按宏顶层 `baseDir` 解析——命令行 `run-macro.mjs` 与桌面程序回放已保存的宏时,没写 `baseDir` 就按宏文件所在目录(写了相对目录也以宏文件目录为基准),否则按当前工作目录。文件不存在时这一步失败并报出是哪个文件。和其它步骤一样受回放档的超时(`stepTimeoutMs.upload`)与出错策略约束。表单里 📁 可从本机多选文件。
- **会话**:回放开始时所在的会话叫 `default`(带录制时注入的登录态);第一次切到新名字时新建一个干净的会话,可以来回切。请求拦截 / JS Hook 只作用于 `default` 会话。

**命令行回放**(先 `npm run build`):

```bash
node scripts/acceptance-demo-server.mjs            # 另开一个终端:陪练页 http://127.0.0.1:8894/
node scripts/run-macro.mjs examples/demo-acceptance.json --headless --report test-results/report.json
echo $?                                            # 0 = 通过,1 = 失败,2 = 用法错误
```

可选 `--continue-on-fail`(检查失败也跑完)、`--timeout <毫秒>`、`--errors-dir <目录>`。输出最后一行固定是「验收结果:通过 / 失败」;`--report` 写出含每条检查结果的 JSON。示例宏:`examples/demo-acceptance.json`(悬停出菜单 → 点菜单项 → 拖动 → 上传附件 → 检查文字和个数,附件在 `examples/upload/`)、`examples/demo-two-sessions.json`(A 发起、B 审批、A 看结果)。

### 人工介入暂停(pause)

遇到需要**人工操作**才能继续的环节(登录、验证码、扫码、二次验证等),可在任意步骤前后插入 `pause` 步骤。回放执行到该步时:

1. 有头的浏览器窗口**停在当前页**且保持可交互;
2. 程序主窗弹出模态框显示 `reason` 提示;
3. 你切到浏览器窗口手动完成操作(登录/扫码/过验证码),回主窗点「**继续**」,回放恢复执行后续步骤。

```json
{ "type": "pause", "reason": "请手动扫码登录后点继续", "timeout": 120000 }
```

- `reason`:模态框里显示的提示文案(可省略)。
- `timeout`:无人值守时的等待上限(毫秒);省略则**无限等待**。超时按回放失败处理(截图 + 关闭浏览器)。
- **插入方式**:步骤列表右键「在此前/此后插入暂停」,或工具栏「插入暂停」(追加到末尾);右键 pause 步骤可改提示文案。
- **注意**:`pause` 步骤**不能同时标记为翻页**(回放主循环会跳过翻页步骤,二者互斥)。

### 选择器生成优先级

录制时为元素生成稳定选择器,优先级:
`data-testid` → `id` → `name` → `aria-label` → role+文本(XPath) → class → CSS path → 绝对 XPath 兜底。
每个候选都会校验唯一性,命中唯一才采用。

### 提取规则(extract)

四种模式(`mode`):`single`(整页单行)/ `list`(逐项采字段)/ `list-detail`(逐项进详情页采字段)/ `list-action`(逐项按序执行动作、不采数据,常用于逐项点按钮下载)。

- **single**:整页单字段提取
  ```json
  { "mode": "single", "fields": [ { "name": "title", "selector": "h1", "type": "text" } ] }
  ```
- **list**:遍历列表项提取(`listSelector` 定位每条,字段选择器在条目内查找)
  ```json
  {
      "mode": "list",
      "listSelector": ".item",
      "fields": [
          { "name": "title", "selector": ".title", "type": "text" },
          { "name": "link", "selector": "a", "type": "attr", "attr": "href" }
      ]
  }
  ```
- **list-action**:遍历列表项,逐项按序执行动作(`actionSelector` 单字符串 / 多动作数组,每动作可带 `scope`:`item` 项内 / `page` 全局)。
  - **行级筛选** `filter`(可选):仅匹配条件的行才执行动作。`vars` 声明命名变量(选择器 + `scope` + `source`),`conditions` 是布尔表达式数组(内置变量 `text`/`html`,函数 `contains(a,b)`/`match(str,pattern)`),多条按 `match`(`all`=AND / `any`=OR)组合;失败即安全。
  - **动作级筛选**(gate):给某个动作对象挂 `filter`(结构同上),执行该动作**前**对**实时页面**求值——因在动作序列中途,前序动作弹出的**弹窗此刻已在 DOM**,用 `scope:"page"` 的变量即可读弹窗内的值。不满足时按 `onFilterFail` 处置:`abort`(缺省)中止本行剩余动作 / `skip` 仅跳过本动作。可选 `waitFor` 选择器,在判定/点击前先等弹窗渲染。
  - **收尾动作** `finally`:给某个动作标 `"finally": true`,该动作总会在本行末尾执行一次(即使前面 gate 中止),忽略自身 gate,常用于**关闭弹窗**以免遮挡下一行点击。
  ```json
  {
      "mode": "list-action",
      "listSelector": ".item",
      "actionSelector": [
          ".open",
          {
              "selector": "#modal .download", "scope": "page", "waitFor": "#modal",
              "onFilterFail": "abort",
              "filter": {
                  "vars": [ { "name": "type", "selector": "#modal .type", "scope": "page", "source": "text" } ],
                  "conditions": [ "type == \"向多人转账\"" ]
              }
          },
          { "selector": "#modal .close", "scope": "page", "finally": true }
      ]
  }
  ```

字段类型(`type`):

| type | 说明 |
| -- | -- |
| `text` | 提取 innerText |
| `html` | 提取 innerHTML |
| `attr` | 提取指定属性(需配合 `attr` 字段) |
| `href` | 提取 href 属性 |
| `src` | 提取 src 属性 |

## AI 提取(对接 openclaw agent 自动生成规则)

不想手写选择器时,可让 **openclaw agent** 看页面 HTML 自动生成上面的 `extract` 规则。macro 作为 WebSocket 客户端连本机 **OpenClaw Gateway**(Ed25519 签名认证),把「采集需求 + 网页 HTML」发给指定 agent,收回规则 JSON。

**用法**:打开目标网页 → 在侧栏「AI 提取」区选择 **agent**、用一句话填写**采集需求**(如「采集每个商品的标题、价格、详情链接」)→ 点「**AI 生成规则**」→ 生成的规则自动填入「提取规则」框,可直接「运行宏」。

### 前置条件

1. **OpenClaw Gateway 正在运行**(默认 `ws://127.0.0.1:18799`)。
2. 本机存在 `~/.openclaw/openclaw.json`(含 `gateway.auth.token`)与 `~/.openclaw/identity/device.json`(Ed25519 身份)。
3. **创建一个用于提取的 agent**(一次性):
   ```bash
   openclaw agents add webextract --non-interactive \
     --workspace C:\Users\Administrator\.openclaw\workspace-webextract
   ```
   然后把该 workspace 的 `SOUL.md` 定位为「只输出 ExtractConfig JSON 的提取规则生成器」(本项目已附示例)。`openclaw agents list` 可确认,`openclaw agents delete webextract` 可回滚。

### 配置文件 `ai-config.json`(项目根,首次运行自动生成)

采用 **profile 列表**,每档指定一个 openclaw agent 目标,可配多个:

```jsonc
{
    "defaultProfile": "webextract",
    "profiles": [
        { "id": "webextract", "label": "网页提取 Agent(webextract)",
          "agentId": "webextract", "sessionKeyPrefix": "agent:webextract:macro:extract", "timeout": 120000 }
    ],
    "openclaw": {},                  // 可覆盖 { "url": "ws://...", "token": "..." },默认自动读 ~/.openclaw
    "systemPrompt": "……(可改)",
    "promptTemplate": "……支持占位符 {requirement} 与 {html}"
}
```

- 实际 `sessionKey` = `sessionKeyPrefix` + `:` + 随机 uuid;`agentId` 即 OpenClaw 中注册的 agent。
- 协议:连 Gateway → 收 `connect.challenge` → Ed25519 签名 `connect` 认证 → `chat.send`(`deliver:false`)→ 等 `chat` final 事件取文本。实现见 `src/core/openclaw-client.ts`(参考 `D:\git_object\aiAgentServicer`)。
- HTML 发送前会去掉 script/style/注释降噪(不截断长度)。

### 先单独自检(验证对接整链,需先 `npm run build` 且 Gateway 运行)

```bash
node scripts/test-ai.mjs                 # 用默认档(webextract)
node scripts/test-ai.mjs webextract "采集标题和价格"
```

> 自检会连 Gateway、认证、发样例 HTML 给 agent,并打印返回的规则 JSON。失败时打印原始回复便于排查。

## MCP 服务(给 AI agent 跑宏)

别的项目里的 AI agent(如 Claude Code)不读本项目源码,也能通过 MCP 用本项目的回放引擎做网页验收:跑宏、查进度、在 `pause` 暂停点接手查看页面、取结构化结果。设计见 `MCP服务设计.html`。

- 只做 macro 独有的部分。随意浏览网页请用 Playwright MCP;本服务暂停时查看的是**宏自己的浏览器**(带宏跑出来的登录状态)。
- 不认识任何具体项目。建账号、造数据、删数据由调用方在跑宏前后做,或在暂停点接手时做。
- 不提供执行任意 JS 的工具。
- 只在源码目录用(先 `npm install && npm run build`);打包后的桌面应用不带 MCP。

### 注册到 Claude Code

在调用方项目根目录的 `.mcp.json` 里加:

```json
{
    "mcpServers": {
        "macro": {
            "command": "node",
            "args": [
                "D:/git_object/macro/dist/mcp/server.js",
                "--allowed-root", ".",
                "--output-dir", ".macro-mcp",
                "--headless"
            ]
        }
    }
}
```

启动参数(命令行优先,其次环境变量):

| 命令行 | 环境变量 | 缺省 |
| -- | -- | -- |
| `--allowed-root <目录>`(可多次) | `MACRO_MCP_ALLOWED_ROOTS`(多个用系统路径分隔符分开) | 启动目录 |
| `--output-dir <目录>` | `MACRO_MCP_OUTPUT_DIR` | 第一个允许目录下的 `.macro-mcp/` |
| `--browser chrome\|chromium` | `MACRO_MCP_BROWSER` | `chrome`(本机没装自动用自带 Chromium) |
| `--headless` / `--headed` | `MACRO_MCP_HEADLESS=1\|0` | 有头 |
| `--max-concurrent <n>` | `MACRO_MCP_MAX_CONCURRENT` | 1(多出来的排队;暂停的运行也占名额) |

- 宏文件、`baseDir`、上传文件都必须在允许目录之内,用 `..`、符号链接、别的盘符绕出去一律拒绝。
- stdio 传输:客户端断开 = 服务退出,正在跑的运行随之结束并标为「已中断」。每次运行的状态和结果实时写进 `outputDir/runs/<runId>/`(`status.json` / `result.json` / `run.log` / 截图),服务重启后仍能用旧 runId 查结果。
- 服务被强杀时浏览器会跟着退出(Playwright 管道断开),下次启动把残留运行标为「已中断」。

### 工具

步骤序号一律从 1 开始;错误一律中文,写明哪个参数、为什么不行。

| 工具 | 作用 |
| -- | -- |
| `macro_schema` | 宏格式说明:顶层字段、15 种步骤的每个字段、`assert` 8 种检查各要填什么、示例 |
| `macro_validate` | 不开浏览器静态检查(`file` 或 `macro` 二选一,可带 `vars`):不认识的类型、缺必填、类型不对、上传文件不存在或超出允许目录、没替换的 `{{占位}}`;未知字段只警告 |
| `macro_run` | 开始运行,**立刻返回 runId**。参数:`file`/`macro`、`vars`、`headless`、`assertOnFail`、`actionTimeoutMs`(缺省 20000)、`pauseMode`(`handoff` 停下等 agent,缺省;`fail` 无人值守,遇 pause 直接失败)、`label` |
| `macro_wait` | 等到 `paused` / `finished` / `any` 再返回,`timeoutMs` 上限 60000;返回同 status,另带 `reached` |
| `macro_status` | 状态、当前第几步及描述、已用时间、检查通过/失败数;暂停时给原因,排队时给位次和在等谁 |
| `macro_resume` | 从暂停处继续;不在暂停报错。`pause` 自己的 `timeout` 照常生效 |
| `macro_cancel` | 停止运行并关浏览器;排队中的直接出队 |
| `macro_result` | 完整结果:结论、出错步骤、每条检查(期望/实际/会话/截图)、时间、日志最后 200 行;`includeImages=true` 附失败截图(最多 5 张) |
| `macro_runs` | 最近的运行(含重启前的) |
| `macro_inspect` | **仅暂停时**只读看页面:`screenshot`(整页或元素)、`snapshot`(页面骨架,默认只展开 3 层,看不见的只记数、同结构一长串只列前 3 个、长文字标全长,传 `selector` 展开某一块;`mode=aria` 为无障碍树)、`query`(匹配个数 + 前 N 个的可见性、完整文字、属性) |
| `macro_try_step` | **仅暂停时**在某会话里临时执行一步(格式同宏步骤),试选择器和交互;不计入本次结果,不支持 `pause` / `session` |

### 完整示例:从 run 到 result

```text
macro_run    { "file": "e2e/login.json", "vars": { "user": "qa01" }, "label": "登录冒烟" }
  → { "runId": "20261201-153012-a7f3", "status": "running" }

macro_wait   { "runId": "20261201-153012-a7f3", "until": "paused", "timeoutMs": 60000 }
  → { "status": "paused", "reached": true, "pause": { "step": 4, "reason": "请处理验证码" }, ... }

macro_inspect  { "runId": "...", "action": "snapshot" }                       # 先看骨架
macro_inspect  { "runId": "...", "action": "snapshot", "selector": "form" }   # 再展开某一块
macro_try_step { "runId": "...", "step": { "type": "fill", "selector": "#captcha", "value": "1234" } }
macro_resume   { "runId": "..." }

macro_wait   { "runId": "...", "until": "finished", "timeoutMs": 60000 }
  → { "status": "finished", "verdict": "fail", "asserts": { "passed": 3, "failed": 1 }, ... }

macro_result { "runId": "...", "includeImages": true }
  → { "verdict": "fail", "error": null,
      "assertions": [ { "step": 7, "name": "欢迎语", "passed": false,
                        "expected": ".welcome 的文字包含「欢迎」", "actual": "文字「请先登录」",
                        "screenshot": ".../errors/assert-fail-....png" }, ... ],
      "logTail": [ ... ], "resultFile": ".../runs/20261201-153012-a7f3/result.json" }
  + 失败截图
```

自检:`node scripts/verify-mcp-schema.mjs`(说明表与 `macro-types.ts` 对齐)、`verify-mcp-validate.mjs`、`verify-mcp-e2e.mjs`、`verify-mcp-runs.mjs`(均已登记进 `npm test`)。

## 错误处理

回放出错时:

- 日志区给出**失败步骤序号、步骤类型、selector、当前页面 URL、错误原因**
- 自动截图保存到 `errors/error-{时间戳}.png`

### 回放超时

回放默认超时为 **60 秒**(影响 click / goto / waitForSelector 等动作,包括点击后等待页面跳转加载)。
若目标站点加载较慢导致超时,可用环境变量 `MACRO_TIMEOUT`(毫秒)调大,例如 `MACRO_TIMEOUT=90000 npm run dev`。

## 已知限制(第一版)

- `waitForSelector` **不会自动录制**(可靠的自动判定成本较高)。DSL、回放引擎与示例均完整支持该步骤,可在保存的 JSON 中手动添加;回放点击时也依赖 Playwright 内置的 auto-wait 兜底。
- 录制依赖图形界面交互,因此录制必须在本机桌面环境进行。
- 验证码/扫码等需人工操作的环节:可用 `pause` 步骤人工介入(见上文),暂不含自动识别;登录态持久化(免重复登录)为后续计划。
- 第一版不含:云采集、代理池、验证码自动识别、登录态持久化、AI 自动修复等。

## 演示

`examples/demo-macro.json` 已配置为采集 `https://books.toscrape.com/` 首页书籍的标题、价格、链接,
直接「加载宏」→「运行宏」→「导出 Excel」即可看到完整效果。

## 无头自检(可选)

无需打开界面,直接验证「回放 → 提取 → 导出 Excel」管道是否正常:

```bash
npm run build
# Windows PowerShell:$env:MACRO_HEADLESS=1; node scripts/verify-core.mjs
# Git Bash / macOS / Linux:
MACRO_HEADLESS=1 node scripts/verify-core.mjs
```

成功会在 `exports/` 生成 `verify-result.xlsx`,并打印提取行数。

## 故障排查

- **启动后报 `Cannot read properties of undefined (reading 'whenReady')`**:
  当前环境设置了 `ELECTRON_RUN_AS_NODE=1`(常见于 VSCode 扩展宿主),使 Electron 退化为普通 Node。
  请使用 `npm start` / `npm run dev`(已通过 `scripts/start.mjs` 自动剥离该变量),不要直接执行 `electron .`。
- **`npm install` 卡在下载 Chromium**:重试 `npx playwright install chromium`,或检查网络。
