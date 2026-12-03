# v1.5 首发插件候选清单（#41 grilling 证据）

> 一句话：`docs/research/dsh-v1.5-profile-and-ui.zh.md` 只证明了 profile / patch / 安装器“能做到什么”，没有逐插件回答“带哪些、不带会失去什么、带上的代价是什么”——它既没有列官方 base+web-app 的既有能力基线，也没有体积、依赖、native/联网/杀软风险和“能否干净排除”的判断，所以照它无法做出首发清单。

- 归属：map #37 → wayfinder 票 #41（`wayfinder:grilling`）。
- 本笔记只提供证据与选项，**不做最终决定、不关 #41**；是否复议 #41 已 CLOSED 的结论由 lead 与用户决定。
- 取证时间：2026-12-02，本机（Windows 11 x64）实测 + 安装包解包 + 源码静态扫描。
- 相关票据：#39（cordis.patch.yml 写入方）、#42（运行时依赖）、#46（合拢验收）、#47（打包工具，评论 m00147）。

---

## 0. 一眼结论（给 grilling 的五条）

1. **#41 的两处“不带就失去”断言与实据不符。** 官方桌面默认 agent 预设（`standard`）里**已经启用** `tool-web`（`web_search`/`web_fetch`，DeepSeek 官方 provider）和 `tool-todo`（`todo_write`），并且本会话工具表里就能直接看到这两个工具。不装 `dsh-free-search`，用户仍然可以“查资料”；不装 `dsh-todo-board`，agent 仍然有多步待办（只是没有跨会话看板 UI）。
2. **官方默认集里没有任何第三方 bundle。** 每个候选都是“全量发给所有厂内同事、无法按人选择”的决定；#41 说的“可选”在 v1.5 确实不存在。
3. **体积不是主要门槛，native 模块、外部浏览器、session 派生、provider 接管才是。** 最小集（base+web-app+laser）≈ 0.4MB 第三方增量；最大的候选 `dsh-univer-office` 安装树 283.9MB、含 2 个 win32-x64 `.node`、渲染还要系统 Edge/Chrome。
4. **Python 不是新增风险。** 安装包已自带 `resources/runtime/primary-runtime`（Python 3.12.14 + openpyxl 3.1.5 + Pillow 12.3.0 + python-docx/pptx），官方 `skill-office` 本身就用它；laser-report 只是复用同一个解释器。
5. **真正必须在 #42 验的是五件事：** `.node` 加载与杀软、Edge 无头渲染、`web` provider id 残值、绿盾（TSD）把 `.py/.md` 打包成密文、`deepseek-flash` 的图片输入是否真的可用（laser 识图依赖它）。

---

## 1. 基线：官方桌面默认集（不可排除）

桌面安装 = `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app` 两个 bundle（`0.2.2-rc.5`，MIT，见 `C:/Users/s0364/AppData/Local/Programs/DeepSeek Harness/resources/app.asar.unpacked/dsh` 与 `D:/dsh_dev/.cache/app-asar-rc5/dsh/node_modules/@deepseek-ai/`）。二者叠加后的完整配置可用 `--dump-config` 看到：`D:/dsh_dev/.cache/v15-probe/config-preset.yml`。

**关键易错点（我一度也读错）：** bundle 层 `D:/dsh_dev/.cache/dsh-t5/web-app/package/cordis.patch.yml:607-611` 把 `tool-todo`、`tool-web` 置 `disabled: true`；但 `D:/dsh_dev/.cache/dsh-t5/web-app/package/presets/standard.patch.yml:119-131` 在 `standard` 预设里重新启用它们，且 `agent-preset-registry` 的 `default: standard`（`D:/dsh_dev/.cache/v15-probe/config-preset.yml` 中 `- id: agent-preset-registry ... default: standard`）。**所以“bundle 层 disabled”不等于“用户拿不到”。**

`standard` 预设实际给 agent 的工具/能力（`presets/standard.patch.yml:1-137`）：

| 用户价值 | 官方行 | 备注 |
|---|---|---|
| 对话 / 工作区 | `persona`、`agent-instructions`、`ui-*`、`workspace*` | 核心，不可拆 |
| 文件读写 / 搜索 | `tool-fs`、`tool-fs-search`、`ui-sidebar-files`、`workspace-files`、`file-upload` | Windows 下 `applyPatch: false` |
| 终端 | `tool-pwsh`（win）/ `tool-bash`（非 win，禁用）、`ui-sidebar-terminal`、`terminal-controller` | 侧栏终端 + agent 可执行命令 |
| 联网检索 | `web` + `web-search-deepseek`（`apiKeyEnv: DEEPSEEK_API_KEY`）+ `web-fetch-http` + `tool-web(fetch: true, searchTimeoutMs: 60000)` | **默认就有**，用用户那唯一一把 DeepSeek key |
| 多步待办 | `tool-todo`（`todo_write`） | 会话内可见；没有跨会话看板 |
| Office | `office-kit`（依赖 `@deepseek-ai/libreoffice-kit 0.2.3`）+ `skill-office`（Word/PPT/Excel 工作流）+ `tool-office`（渲染/转换/重算） | 官方 Office 能力靠 LibreOffice 转换 + Python 工作流 |
| 技能 | `skill` + `skill-filesystem` + `tool-skill` | 本会话的 skill 目录 |
| 子代理 / 团队 | `subagent`、`agent-team`、`tool-subagent*` | 高级能力，非技术用户基本用不到 |
| 定时 / 后台 | `tool-schedule`、`tool-jobs` | |
| MCP | `mcp-manager`、`mcp-resources`、`mcp-client` | 设置驱动的 MCP 舰队 |
| 插件管理 | `plugin-manager`、`plugin-market`、`tool-plugin-manager`、`tool-plugin-market` | `tool-plugin-market` 在预设里 `disabled: true` |

**基线给本轮讨论带来的两个硬事实：**
- “联网检索”“多步待办”“Office 文档”“终端”都不是第三方插件带来的能力，第三方插件带来的是**不同的实现或额外交互**。
- 官方搜索 provider 的稳定 id 是 `deepseek-official`（`dsh-web-search-deepseek/lib/index.js:16`：`const DEEPSEEK_PROVIDER_ID = "deepseek-official"`），抓取 provider 是 `http`。`dsh-web` 的选择语义（`dsh-web/lib/index.js:24-27` 注释）：“配置的 provider 必须存在且可用；否则要求恰好一个可用 provider”，即**配置里写一个不存在的 id 是错误路径，不是静默回退**。

---

## 2. 候选总表（按用户价值分组）

口径：体积 = 依赖闭包解包后的安装树，排除嵌套 `node_modules`，单位 MB，2026-12-02 本机实测；与 #41 表里的数不同（见 §5.1）。官方默认集 = 该能力/实现是否已在 base+web-app 里。

| 组 | 候选（bundle / plugin id） | 用途 | 官方默认集？ | 体积 / 依赖 | 主要风险 | 能否干净排除 |
|---|---|---|---|---|---|---|
| 基础聊天·工作区 | `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app` | 应用本体 | 是（本体） | — | — | 否 |
| 文件 | （无第三方候选） | 文件读写/搜索/侧栏 | 是 | — | — | — |
| Office / 文档 | `dsh-univer-office`（patch id `univer`） | 表格/文档/幻灯片预览与在线编辑、浮动工作台 | 部分（官方 `office-kit`+`skill-office` 只做转换/渲染/重算，不做编辑 UI） | **283.9** / 2793 文件 / 30 包 / 2 个 `.node`；依赖 `@puppeteer/browsers`、`puppeteer-core`、`@univerjs-pro/*`；Apache-2.0；`node>=22.19.0` | native x64、无头 Edge/Chrome、内置 Gateway/Viewer（含 `ws`）、首次渲染慢 | 可以（删依赖即可，无 profile 配置行） |
| 终端 | （无第三方候选） | — | 是 | — | — | — |
| 搜索 | `dsh-free-search`（patch id `web-search-free`） | 42 个搜索引擎、免 key 引擎、平台搜索、多引擎合并、时间过滤 | 否（官方已有 DeepSeek 搜索，但需 key、单一引擎） | 1.2 / 79 文件 / 0 依赖；MIT；`dsh>=0.2.1-rc.2 <0.4.0-0` | **接管 `ctx.web` provider**（ddg / fs-quality-fetch）；外呼 bing/ddg/tavily 等；工具数多（本会话 11+ 个 search 工具） | 可以，但**必须同时改 profile 的 `web` 行**（见 §4.1） |
| 多步 / 待办 | `dsh-todo-board`（patch id `todo-board`） | 跨会话 TODO 板、浮窗、自动续跑/自动新开会话 | 否（官方只有会话内 `todo_write`） | 3.4 / 29 文件 / 0 依赖；MIT；`node>=22.19`、`dsh>=0.1.7-rc.2` | 会**派生新会话**（每回合上限 10）、自带 HTTP 路由与凭据、审批弹窗 | 可以（insert-only patch） |
| 图片生成 | `dsh-image-gen`（patch id `image-gen`） | 生图/改图工具与设置页 | 否 | 35.9 / 0 依赖；Apache-2.0；`^22.19.0 \|\| >=24.0.0` | 需要第二把 key（DashScope/OpenAI/xAI/Gemini/ComfyUI），v1.5 只有 DeepSeek key → 工具在但必然失败 | 可以，但**必须删 profile 的 `image-gen` 配置行**（否则 name 悬空） |
| 插件生态 / MCP | `dshmarket`（patch id `dsh-market`）、`dsh-skill-mcp-manager`（patch id `skill-mcp-manager`） | 可视化插件市场；Skills/MCP 可视管理 | 否（官方已有 `plugin-manager`/`plugin-market`/`mcp-manager`） | 5.9 / 依赖 js-yaml+undici；18.0 / 94 包 / 依赖 MCP SDK+cross-spawn+yaml；均 MIT | dshmarket 支持一键装插件（违反“运行时不装插件”）；skill-mcp 与官方 MCP 管理器重叠 | 可以（删依赖） |
| 长会话 / 上下文 | `billion-context`（patch ids `bili-native`、`bili-compaction-gate` 等） | 压缩/长会话引擎 | 否（官方有 `compaction-basic`+`tool-result-pruner`） | 95.6 / 75 包 / 依赖 mysql2+zod+jimp；MIT；`node>=20` | **重写 compaction 层**（`compaction-basic auto:false`、`command-compact disabled`）；官方自述“误关 gate 会 brick 会话创建” | 可以（自带 patch 随包移除；需清 profile 覆盖） |
| 开发技能 | `dsh-mattpocock-skills-deck`（patch ids `dsh-mattpocock-skills-deck`、`...-tools`） | 27 个工程/效率技能、GitHub/GitLab issue | 否 | 10.7 / 5 包 / 依赖 dsh-log+dsh-plugin-update+yaml；MIT | 面向开发者；外呼 GitHub；对厂内同事无价值 | 可以 |
| 余额挂件 | `dsh-whale-widget`（patch id `dsh-whale-widget`） | 右下角余额/今日消耗/峰谷价 | 否 | 6.9 / 24 文件 / 0 依赖；MIT | 外呼 `api.deepseek.com` 等 8 个 provider 主机；功能范围大（气泡/音效/动图） | 可以 |
| 业务报表 | `@local/dsh-laser-report`（patch id `laser-report`） | 工艺照片 → 工艺结果汇总 xlsx（`laser_report`、`laser_power_fix`） | 否（业务独有） | 0.4 / 21 文件 / 0 依赖；**无 license 字段、无 engines 字段**；`private: true` | 依赖 Python（openpyxl+Pillow）、识图模型、绿盾密文打包、输出 xlsx 被加密 | 可以，但排除=放弃 v1.5 唯一业务价值 |

---

## 3. 逐个候选的关键证据

### 3.1 Office / 文档：`dsh-univer-office` 0.6.2

- 定位：`description` = “DSH × Univer integration with a bundled collaboration Gateway and Viewer: inline previews, live floating Worktree windows, and session-end review actions”。即**打开/编辑 Office 文件**，不是“生成文档”。
- 官方基线已经覆盖“生成/转换/重算”：`dsh-office-kit` 依赖 `@deepseek-ai/libreoffice-kit 0.2.3`，`dsh-tool-office` 描述为 “rendering, converting, and recalculating documents”，`dsh-skill-office` 是 “Bundled Word, PowerPoint, and Excel workflows”。laser-report 自己用 openpyxl 写 xlsx，不依赖 univer。
- 体积/依赖：安装树 283.9MB（2793 文件，30 包），是官方默认集里单个包的数十倍（官方常规包 0.3–6MB，最大的默认包 `dsh-client-ui-sidebar-documentpreview` 13.1MB）。`dependencies` 含 `@puppeteer/browsers`、`puppeteer-core`、`@univerjs-pro/cli-assets`、`@univerjs-pro/engine-formula-rust-binding`、`@univerjs-pro/exchange-node-binding`。
- **native 实证**：`node_modules/@univerjs-pro/engine-formula-rust-binding-win32-x64-msvc/univer-formula.win32-x64-msvc.node`、`.../exchange-node-binding-win32-x64-msvc/univer-exchange-node.win32-x64-msvc.node`。win32-x64 专用，架构锁死；未签名 `.node` 在绿盾/杀软下是高概率拦截点。
- **渲染要外部浏览器**：`dsh-univer-office/lib/index.js:10470` 引入 `@puppeteer/browsers` 的 `install`/`computeExecutablePath`/`getInstalledBrowsers`；`:11016-11032` 的 `resolveBrowserExecutablePath2` 在 Windows 上依次找 `%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe`、`%ProgramFiles%\...\msedge.exe`、`%LOCALAPPDATA%\...\msedge.exe`；失败时错误串（`:11273`）是 “install Chrome/Chromium/Edge, set <ENV>, or configure browserExecutablePath”。**即：不自动下载浏览器，但导出 PDF/PNG 必须有 Edge/Chrome 且能无头启动。**
- 附带 `ws@8.21.3` 与 “bundled Gateway/Viewer”，很可能在本机起一个 HTTP/WS 端口；非技术用户遇到防火墙弹窗无法判断。**#42 需要实测是否监听端口、端口号、是否可关。**
- 官方默认集的 “Office” 与 univer 的关系：官方解决“生成/转换/预览（只读侧栏）”，univer 解决“编辑/工作台”。若 v1.5 的验收里没有“用户在应用内改表格”，univer 的 284MB 买不到业务价值。

### 3.2 搜索：`dsh-free-search` 0.9.88

- 它不是“新增一个搜索工具”，而是**替换 `ctx.web` 的 provider**。本机 profile 的 patch 把 `web` 行改成 `fetchProvider: fs-quality-fetch`、`searchProvider: ddg`（`C:/Users/s0364/.dsh/profiles/desktop/cordis.patch.yml:505-509`），这两个 id 都由 free-search 注册。
- **排除路径是现成的**：free-search 自带撤销接管动作（`lib/index.js:765-785` 的 `restoreOfficialProvider()`：`ddg → deepseek-official`、`fs-quality-fetch → http`），以及不加载插件也能跑的 CLI（`bin/restore.js`，注释 `#159: restore the web provider fields this plugin wrote into the profile patch`，支持 `npx dsh-free-search restore --dry-run`）。这反过来证明：**如果只删依赖、不改 patch，会留下失效的 provider id**，而 `dsh-web` 对“配置的 provider 不存在”是报错路径。
- 价值：42 个引擎、免 key 引擎（bing/ddg/searxng/exa/tavily/…）、`platform_search`/`video_search`/`weather`/`advanced_search`/`multi_search`/`research`/`cache_search`/`domain_search` 等工具（本会话工具表可见），以及 `web_fetch` 质量链。
- 代价：接管语义（排查时容易误判“官方搜索坏了”）、外呼主机多且部分在厂内网络不可达、工具目录膨胀（对非技术用户，工具越多模型越容易乱选）。
- 与 #41 断言的关系：`#41` 说“不带 free-search → v1.5 没有联网检索”。实据是**官方 `web-search-deepseek` + `tool-web` 在 standard 预设里已启用**，只需要 `DEEPSEEK_API_KEY`（v1.5 本来就要填）。所以正确的表述是：“不带 free-search → 只有 DeepSeek 单一引擎，没有免 key/多引擎/平台搜索”。

### 3.3 多步 / 待办：`dsh-todo-board` 0.13.5

- 官方基线：`tool-todo` → `todo_write`（`dsh-tool-todo` 描述 “Model-facing todo_write tool”），会话内可见、有进度。todo-board 的增量是**跨会话看板 + 浮窗 + 自动续跑/自动新开会话**（`lib/index.js:28`：`MODES = ['remind','resume','newSession']`）。
- 风险在 “newSession”：`lib/index.js:52` `MAX_TURN_SESSIONS = 10`，注释说 “a board that can spawn sessions and burn tokens”（`:349`）。对非技术用户，勾错一个模式就会在后台开新会话烧 token，而 UI 上未必看得出。
- 它还有自己的 HTTP 路由（`/dsh-todo-board/api`，patch 注释写明 “板子路由另需浏览器会话凭据”）——桌面版是本地端口，安全上可接受，但多了一个要解释的东西。
- 可排除性最好：它的 patch 是纯 `insert`（`cordis.patch.yml` 只有一条 insert），profile 侧没有配置行，删依赖即彻底移除。

### 3.4 业务：`@local/dsh-laser-report` 0.2.0

- 工具：`laser_report`（`index.js:40` `TOOL_NAME = 'laser_report'`，注册于 `:1450`）、`laser_power_fix`（`:1454`、注册于 `:1539`）。
- Python 解析顺序（`lib/python.js`）：`config.pythonPath` → env `DSH_PYTHON` → `~/.dsh/dsh-runtimes/*/dependencies/python/python.exe` → `PATH` 的 `python/python3/py`；探测串 `import openpyxl, PIL`；全失败报 “找不到可用的 Python（需要 openpyxl 与 Pillow）”。
- 识图（`lib/vision.js:264-269`）：`ctx.get('llm').prepareCall({provider, model, maxTokens})` + image attachment；默认路由 `deepseek/deepseek-flash`；无 llm 服务时报 “本进程没有可用的 llm 服务，无法识图”。
- **关键正面证据**：安装包自带 `resources/runtime/primary-runtime/dependencies/python/python.exe`（`runtime.json`：`python 3.12.14`、`payloadDigest 0881fbf6…374f`、`pythonPackages` 含 `openpyxl 3.1.5`、`Pillow 12.3.0`、`python-docx 1.2.0`、`python-pptx 1.0.2`、`XlsxWriter 3.2.9`），用户侧 `C:/Users/s0364/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe` 实测可用（`3.12.14` / `openpyxl 3.1.5` / `Pillow 12.3.0`）。官方 `skill-office` 配置 `pythonEnvironment: workspace-dependencies`（desktop + `DSH_PRIMARY_RUNTIME` 时）也依赖同一份运行时。
- 风险：① 打包时绿盾密文（见 §6）；② 输出 xlsx 可能被绿盾加密，用 Office 打开正常但被其他程序读会乱码；③ 默认模型是否真的支持图片输入（profile 里 `deepseek-flash` 声明 `input: [text, image]`，见 `C:/Users/s0364/.dsh/profiles/desktop/cordis.patch.yml:457-472`，但声明≠端到端可用）；④ 首次运行若 `~/.dsh/dsh-runtimes` 还没解包，解析器可能找不到 Python（`resources/runtime/primary-runtime` 与 `~/.dsh/dsh-runtimes` 是两份）。

### 3.5 其余候选（为什么证据上不优先）

- **`billion-context`**：`dsh.bundle.patch.yml` 里 `- id: compaction-basic config: {auto: false}`、`- id: command-compact disabled: true`，并用 `bili-compaction-gate` 让 Web 预设等待它的 overlay；注释明确 “Do NOT disable the bili-compaction-gate entry itself … to uninstall, remove billion-context from dsh.profile.bundles”。它改的是**上下文压缩核心**，与官方 `compaction-basic` 在预设里的嵌套行存在已知的地址不到问题（注释 #1772/#2474/#3354）。95.6MB/75 包，收益是“月级长会话”，厂内单人短任务用不上。
- **`dsh-image-gen`**：0 依赖、Apache-2.0，但它需要第二家 provider 的 key；v1.5 只有一把 DeepSeek key → 工具暴露但必然报错。profile 还专门写了 24 行 `image-gen` 配置（`cordis.patch.yml:479-502`），删包必须一起删这段。
- **`dsh-skill-mcp-manager`**：94 包/18MB，功能是 “on-demand MCP loading + 可视管理”，而官方已有 `mcp-manager`（“settings-driven fleet … runtime status, restart, probe”）与 `skill`/`skill-filesystem`；它增加的是管理 UI，不是新能力。
- **`dshmarket`**：官方已有 `plugin-manager`/`plugin-market`；它提供 “one-click install community plugins”，直接违反 map #37 的“构建期固定 manifest、运行时不装插件”，也与 `AGENTS.md` “Runtime install/remove is not part of the current v1” 冲突。
- **`dsh-mattpocock-skills-deck`**：27 个工程技能 + GitHub/GitLab issue，目标读者是开发者；外呼 `github.com`/`gitlab.com`/`cli.github.com`。
- **`dsh-whale-widget`**：功能最“无害”（6.9MB、0 依赖、无 patch 配置），但外呼 `api.deepseek.com` 等 8 家主机，且功能范围（气泡/音效/动图）超出“余额可见”。如果只想要余额，应另开更小的票，而不是整包引入。

---

## 4. 排除/保留的操作性结论（给 #39/#42）

### 4.1 排除 free-search 的正确姿势
1. 从 profile `package.json` 的 `dsh.profile.bundles` 删 `dsh-free-search`；
2. 把 profile `cordis.patch.yml` 的 `web` 行（`:505-509`）改成官方值：`fetchProvider: http`、`searchProvider: deepseek-official`（或整行删掉走默认）；
3. 不要只删依赖——否则 `web` 行指向不存在的 `ddg`/`fs-quality-fetch`，`web_search`/`web_fetch` 进入“provider 不可用”错误路径；
4. 可用 `npx dsh-free-search restore --dry-run` 先看它自己的迁移建议。

### 4.2 排除 image-gen 必须同时删 profile 配置行
profile `:479-502` 是 `- id: image-gen / name: dsh-image-gen` 的显式配置行；删包不删行，`name` 解析不到包。参照 `:503-504` 的 `- id: s003a-report disabled: true`（无 `name` 的陈旧禁用行，当前 profile 能正常加载），说明“只写 disabled 的未知 id”是容忍的，但“带 name 的未知包”不是。

### 4.3 可随手去掉的陈旧行
`C:/Users/s0364/.dsh/profiles/desktop/cordis.patch.yml:503-504` 的 `s003a-report` 行在正式 v1.5 profile 里应删掉（#46 顺手清理）。

---

## 5. 体积口径与数字差异

### 5.1 口径
- 本笔记：**依赖闭包解包后的安装树**（含被提升到 profile 根 `node_modules` 的依赖，排除嵌套 `node_modules`）。
- #41 表里的数（univer 160.6、billion 68.6、skill-mcp 0.9、mattpocock 7.4、dshmarket 3.2）显然不是同一口径（skill-mcp 单包 0.9MB，但 94 个依赖合计 18.0MB；univer 单包 6.9MB 的 `lib/index.js` 只是闭包的一部分）。
- **manifest 的 `sizeMB` 必须先定义口径**，否则 #46 的验收无法比对。建议二选一并写进 manifest：① tgz 字节数；② 解包后安装树（本文口径）。我倾向前者（可复现、与下载/拷贝成本一致），后者作为信息字段。

### 5.2 实测（2026-12-02）
| bundle | 版本 | 安装树 MB | 文件数 | 直接依赖 | license | engines |
|---|---|---|---|---|---|---|
| dsh-univer-office | 0.6.2 | 283.9 | 2793 | 5 | Apache-2.0 | node>=22.19.0 |
| billion-context | 0.1.218 | 95.6 | — | mysql2,zod,jimp | MIT | node>=20 |
| dsh-image-gen | 0.12.4 | 35.9 | — | 0 | Apache-2.0 | `^22.19.0 \|\| >=24` |
| dsh-skill-mcp-manager | 1.2.2 | 18.0 | — | 3 | MIT | — |
| dsh-mattpocock-skills-deck | 1.9.0-beta.33 | 10.7 | — | 3 | MIT | dsh>=0.2.0-rc.2 |
| dsh-whale-widget | 0.4.2 | 6.9 | 24 | 0 | MIT | — |
| dshmarket | 1.73.20 | 5.9 | — | js-yaml,undici | MIT | — |
| dsh-todo-board | 0.13.5 | 3.4 | 29 | 0 | MIT | node>=22.19,dsh>=0.1.7-rc.2 |
| dsh-free-search | 0.9.88 | 1.2 | 79 | 0 | MIT | dsh>=0.2.1-rc.2 <0.4.0-0 |
| @local/dsh-laser-report | 0.2.0 | 0.4 | 21 | 0 | **缺失** | **缺失** |

---

## 6. 绿盾（TSD 透明加密）实测：打包会打密文

- Node 读 `C:/Users/s0364/Desktop/test/plugins/dsh-laser-report/python/laser.py` → 密文头 `%TSD-Header-###%`，98304 字节；同一文件用 runtime `python.exe` 读 → 明文 `# -*- coding: utf-8 -*-`，85660 字符。`README.md` 同样：Node 读 25382 字节密文 vs 明文 13769 字符。
- 含义：**在本机用 `pnpm pack` 打 tgz，Node 读到的是密文，tgz 里就是密文**；sha256 也会随“构建机是否装了绿盾”而不同。
- 后果分层：装了绿盾的机器上 Python 仍能读（透明解密）；没装绿盾的机器上 `.py`/`.md` 是乱码，laser 直接失败；代码审查/静态扫描也会看到密文。
- **#42/#46 必须做**：构建后用 `tar -tzf` + 解包检查 `python/laser.py` 首行是 `# -*- coding: utf-8 -*-` 而不是 `%TSD-Header-###%`；或从无绿盾的检出构建；manifest 的 sha256 记录“实际产物的哈希”，不要声明为可复现构建。

---

## 7. 建议（供 grilling，不是决议）

### 7.1 最小默认集（M0）
`@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app` + `@local/dsh-laser-report@0.2.0`。与 #41 现状一致。
为什么是这些：对话/工作区/文件/终端/联网检索/Office 转换/多步 todo 全部由官方默认集覆盖；唯一厂内业务能力是 laser 报表；第三方增量仅 0.4MB；不引入 native、不引入外部浏览器、不派生会话、不改 provider。
为什么不是那些：见 §3.5 与 §7.3。

### 7.2 若要复议，两个“有证据支撑”的增补点
- **+ free-search（1.2MB）**：只有当 #42 在厂内网络实测“DeepSeek 官方搜索不可用/质量明显差”时成立；收益是免 key + 多引擎；成本是接管 provider、更多外呼、工具目录膨胀。
- **+ todo-board（3.4MB）**：只有当“多步任务对用户可见”被写进 v1.5 验收时成立；收益是跨会话看板；成本是 session 派生（10/回合）与审批交互，需要产品层面的解释成本。

### 7.3 不建议进 v1.5（各自的具体理由）
- univer：284MB/2 native/需要 Edge 无头/Gateway 端口，换来的是“应用内编辑”；laser 的产出用 Excel/WPS 打开即可，编辑不是闭环必需。
- image-gen：没有第二把 key，工具必然失败。
- dshmarket：违反“运行时不装插件”硬约束。
- skill-mcp-manager：与官方 MCP/skill 能力重叠。
- billion-context：改 compaction 核心，收益是长会话，厂内短任务不需要。
- mattpocock：开发者技能，与目标用户不匹配。
- whale-widget：只想要余额的话，整包功能过宽；可另开小票。

### 7.4 留给 grilling 的五个逼问点
1. 既然官方 `tool-web` 默认就带 `web_search/web_fetch`，#41 里“不带 free-search → 没有联网检索”要不要撤回？
2. 官方 `todo_write` 已经能让用户看到多步进度，#41 里“不带 todo-board → 多步不可见”是否成立？如果要的是“跨会话看板”，那是产品选择而不是能力缺失。
3. 用户真正抱怨的是“查不到资料”还是“查得慢/结果差”？后者才需要多引擎，前者不需要。
4. 284MB 的 univer 若只为“在应用里打开表格看一眼”，是否愿意用“官方只读预览 + 外部 Excel/WPS”替代？
5. 如果 v1.5 的验收包含“查资料”，那么 #46 删掉“查资料”或复议 free-search，必须二选一，不能两边不说。

---

## 8. #42 必须验证的运行时依赖（checklist）

| # | 验证项 | 方法 / 通过标准 |
|---|---|---|
| 1 | 全新机器安装后 Python 可用 | 安装后、首次 agent 运行前，`~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe -c "import openpyxl, PIL"` 成功；若不存在，laser 的解析链（config.pythonPath → `DSH_PYTHON` → glob → PATH）必须有任一命中 |
| 2 | Python 版本与包 | 3.12.14 / openpyxl 3.1.5 / Pillow 12.3.0（与 `resources/runtime/primary-runtime/runtime.json` 一致） |
| 3 | 识图模型真能收图 | 用真实工艺照片跑一次 `laser_report`；确认 `deepseek-flash` 的 `input: [text, image]` 在 API 端成立；失败时错误串是 “本进程没有可用的 llm 服务，无法识图” 还是 provider 报错 |
| 4 | 绿盾打包 | tgz 内 `python/laser.py` 首行是 `# -*- coding: utf-8 -*-`；`README.md` 可读；sha256 记录在案 |
| 5 | provider id 残值 | 不装 free-search 时 profile `web` 行为 `deepseek-official`/`http`；`web_search` 用 `DEEPSEEK_API_KEY` 成功；故意留 `ddg` 时确认错误表现（用于文档） |
| 6 | 端到端出表 | 用样张跑 `laser_report` → 生成 xlsx，Excel/WPS 打开无乱码；图片嵌入正确；重名行的 `onDuplicate` 提示对非技术用户是否可理解 |
| 7 | 输出目录与权限 | `office-kit/outputs` 或用户选的目录可写；长路径/中文路径；绿盾对新 xlsx 的影响 |
| 8 | 安装器 profile | 安装后 `~/.dsh/profiles/<name>/package.json` 的 bundles 只有三项；`cordis.patch.yml` 无 `s003a-report` 残行、无 `ddg`/`fs-quality-fetch` |
| 9 | 引擎约束 | node 24.21.0 + dsh 0.2.2-rc.5 满足所有被装包的 `engines`；laser 无 `engines` 字段需人工确认 |
| 10 | 加载错误 | 启动日志无 “plugin not found / provider not registered”；禁用/启用单个插件行不导致会话丢失（AGENTS.md 的全局插件表约束） |

若最终版包含 univer / todo-board，另加：
| 11 | univer native + 浏览器 | 两个 `.node` 能加载（杀软/绿盾不拦）；`msedge.exe` 存在且无头启动成功；Gateway 是否监听端口、端口号、是否被防火墙拦 |
| 12 | todo-board 副作用 | 板子 HTTP 路由需要浏览器凭据；`newSession` 模式下一回合最多 10 个新会话；审批弹窗文案对非技术用户可读 |

---

## 9. #46 必须冻结的 manifest

### 9.1 字段（沿用 #41 草案，补两个）
`{name, version, source{type:"npm"|"file"|"git", ref, sha256}, license, engines, sizeMB{value, basis}, enabled, pythonDeps}`。
- `sizeMB` 拆成 `{value, basis}`，`basis` ∈ `tgz` | `installed`（见 §5.1）。
- `pythonDeps` 只在需要 Python 的包上填写，值取 runtime.json 的精确版本。
- `enabled` 在 v1.5 恒 `true`（全装）；保留字段是为了 v1.6 的 lockfile 语义。

### 9.2 本机已能确定的取值
| name | version | license | engines | 备注 |
|---|---|---|---|---|
| `@deepseek-ai/dsh-base` | 0.2.2-rc.5 | MIT | 待查（package.json 未看到 engines 字段） | 官方 |
| `@deepseek-ai/dsh-web-app` | 0.2.2-rc.5 | MIT | 待查 | 官方 |
| `@local/dsh-laser-report` | 0.2.0 | **缺失，必须补**（私有包，建议 `UNLICENSED` 或内部许可名） | **缺失，必须补**（建议 `node>=22.19.0`） | 私有，`source.type: file`/`git` + 固定 tag + sha256 |

### 9.3 必须一起冻结的“包外的东西”
- profile 的 `dsh.profile.bundles` 列表与顺序（三项）；
- profile `cordis.patch.yml` 的 `web` 行 provider（`deepseek-official`/`http`）与 `agent-default-model`（`deepseek/deepseek-flash`）；
- 运行时载荷：`resources/runtime/primary-runtime/runtime.json` 的 `payloadDigest: 0881fbf610a9a8ef344a9e650f3a4c1b7724260a74eeaefaa9ec31355907374f`、`python 3.12.14`、`node 24.21.0`、`pnpm 11.28.5`；
- 基础应用版本 `0.2.2-rc.5` 与安装器 NSIS 版本；
- 每个包的 tgz sha256（构建期生成，不手写）；
- 若含 @local：私有仓 URL + 固定 tag + 构建机是否装绿盾（影响 sha256）。

### 9.4 manifest 的生成方式
按 #41 评论 m00171 的导向：manifest 是“扫描本机已装 profile → 选择 → 生成安装包”的产物（lockfile），字段不变；因此打包工具（#47）必须先扫描出 `{name, version, license, engines, deps, sizeMB}` 再让用户勾选，而不是手写一张表。

---

## 10. 未验证 / 存疑（诚实清单）

1. 官方 base/web-app 的 `engines` 字段未确认（package.json 读取时文件带 `{};` 前缀的构建产物，需要再核对）。
2. `deepseek-flash` 的图片输入只在 profile 配置里声明，**未做端到端识图测试**。
3. univer 的 Gateway 是否绑定本机端口、端口号、是否需要放行，未实测。
4. 绿盾对 `pnpm pack` 生成的 tgz 是否原样保留密文，未在“无绿盾机器”上复验。
5. `dsh-free-search` 的 42 个引擎在厂内网络的可达性未测（bing/ddg/tavily 都可能被墙或代理拦截）。
6. `dsh-todo-board` 的 HTTP 路由凭据机制在桌面版下的具体表现未测。
7. 官方 `office-kit`/LibreOffice 转换在厂内机器上的实际可用性（是否需要额外二进制）未验证。
8. `@local/dsh-laser-report` 的 license/engines 缺失是包本身的问题，不是读取错误（`package.json` 全文已看）。

---

## 11. 来源（精确路径）

- 官方默认集（合并后的配置）：`D:/dsh_dev/.cache/v15-probe/config-preset.yml`
- 官方 web-app bundle 层禁用：`D:/dsh_dev/.cache/dsh-t5/web-app/package/cordis.patch.yml:607-611`
- 官方 standard preset：`D:/dsh_dev/.cache/dsh-t5/web-app/package/presets/standard.patch.yml:1-137`（`tool-web` 在 `:123-127`，`tool-todo` 在 `:119-122`）
- 官方包：`D:/dsh_dev/.cache/app-asar-rc5/dsh/node_modules/@deepseek-ai/dsh-office-kit/package.json`（依赖 `@deepseek-ai/libreoffice-kit 0.2.3`）、`.../dsh-web-search-deepseek/lib/index.js:16`、`.../dsh-web/lib/index.js:24-27`
- 本机 desktop profile：`C:/Users/s0364/.dsh/profiles/desktop/package.json`、`C:/Users/s0364/.dsh/profiles/desktop/cordis.patch.yml`（`web` 行 `:505-509`，`image-gen` `:479-502`，`deepseek-flash` 的 image 输入 `:457-472`）
- free-search：`C:/Users/s0364/.dsh/profiles/desktop/node_modules/dsh-free-search/lib/index.js:765-785`、`.../bin/restore.js:1-9`
- univer：`C:/Users/s0364/.dsh/profiles/desktop/node_modules/dsh-univer-office/lib/index.js:10470, 11016-11032, 11273`；`.../package.json`；homepage `https://github.com/dream-num/dsh-univer-office`
- billion-context：`C:/Users/s0364/.dsh/profiles/desktop/node_modules/billion-context/dsh.bundle.patch.yml:1-40`
- todo-board：`C:/Users/s0364/.dsh/profiles/desktop/node_modules/dsh-todo-board/lib/index.js:28, 52, 349`；`.../cordis.patch.yml`
- laser-report：`C:/Users/s0364/Desktop/test/plugins/dsh-laser-report/index.js:40, 1450, 1539`；`.../lib/python.js`；`.../lib/vision.js:264-269`；`.../package.json`
- 运行时：`C:/Users/s0364/AppData/Local/Programs/DeepSeek Harness/resources/runtime/primary-runtime/runtime.json`、`.../versions.json`
- 既有笔记：`docs/research/dsh-v1.5-profile-and-ui.zh.md`（第 7 节“仍未确定”第 5 条：第三方 bundle 兼容性矩阵未测）
