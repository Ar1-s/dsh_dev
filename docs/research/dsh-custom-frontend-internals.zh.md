# 自定义前端 + 后端网关驱动 DSH：三面约束能否绕开（rc.5  internals 研究笔记）

> 日期：2026-12-17（发起）— 2026-12-18（续跑完成）
> 版本锁定：DeepSeek Harness **0.2.2-rc.5**（desktop runtime 构建 `3f85d88`）；所有结论只对该版本负责。
> 源码基线：抽取缓存 `D:\dsh_dev\.cache\app-asar-rc5b\dsh\node_modules\@deepseek-ai\`（下称 `PKG\`，grep 定位可用）；精读用安装版 asar 路径 `C:\Users\s0364\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\`（read 工具可开，行号与缓存一致）。
> 读取注意：缓存文件带本机透明加密头（`%TSD-Header-###%`，绿盾类 DLP）；原生 pwsh/部分 read 路径见密文，grep 后端与 asar read 见明文。本笔记行号以 asar 精读为准。
> 前序研究（避免重复，本文只补新面）：`docs/research/dsh-multi-user-feasibility.zh.md`（2026-12-02 汇总）、`.research-worktrees/dsh-rc5-seams/research/dsh-rc5-seams.md`（接缝清单，下称 seams）。
> 标记：**[已核实]** = 本次逐行读过源码；**[推断]** = 由已核实事实推出；**[未证实]** = 需要原型/实测。
> 性质：只读调查，不改 DSH 本体/profile，不跑容器。

## TL;DR

1. **驱动面成立**：`dsh --profile acp` 是官方无头自动化面（ndJSON stdio、一进程并发多 session、每 session 独立 cwd），网关做唯一客户端即可驱动 agent；「所有浏览器=同一 owner」在此面不存在。备选面：SDK-app / SDK-minimal（精简引擎候选）/ headless 一次性任务。
2. **身份/数据平面可绕开**：用户不直连 DSH，按用户过滤由网关代码强制。但 DSH 侧无用户维度（session/list 全量、单 DSH_HOME 根不可多开），过滤责任 100% 在网关。
3. **工具平面默认绕不开**：三平台沙箱都**只限写、读全盘**（bwrap `--ro-bind / /`、Landlock `readOnly:['/']`、Seatbelt `allow default`；fs-sandbox 只围栏写操作）。单进程 + 互不信任用户 = 用户 A 的 agent 可读用户 B 的文件与凭据。
4. **但 rc.5 有进程内按身份收权的实验先例**：`dsh-experimental-liveshare` 注册 `share-viewer` 非 owner 策略 + 按轮次挂载 confined 工具层（路径白名单校验、拒 bash），证明机制可行；**已知逃逸口 run_code(PTC) 不受共享沙箱约束**（官方警告只分享给信任的人），且依赖外部 Liveshare server、实验级未默认启用。
5. **决策含义**：互信内部团队 → 网关+ACP 单进程可行（接受共享凭据/全盘读/全局插件表/单崩溃域）；互不信任 → 维持每用户容器（v2），或投入 liveshare 式收权改造（实验级、工作量大、需堵 run_code）。内存收益 = (N−1)×进程基线，每会话增量未实测（Q6）。

## Q1. ACP 面全貌

### 1.1 两个包各是什么 [已核实]

- `dsh-acp`（monorepo `packages/acp/acp`）：**Cordis 插件**，ACP↔DSH 桥。无 `bin`，`main: lib/index.js`；依赖 `@agentclientprotocol/sdk@1.4.0`；peer 依赖 agents/llm/session/sessionPersistence/attachment/mcp-client/user-approval（`PKG\dsh-acp\package.json:2-14,34-49`）。
- `dsh-acp-app`（`packages/bundle/acp-app`）：**profile bundle**（`dsh.bundle.patch: ./cordis.patch.yml`）+ 命令行/stdin 生命周期插件。依赖 dsh-acp、dsh-cmdline、commander（`PKG\dsh-acp-app\package.json:3,36-45`）。

### 1.2 怎么启动 [已核实]

- CLI = `@deepseek-ai/dsh`（`apps/cli`），`bin: { dsh: lib/bin.js }`，`engines.node >= 24.9.0`（`PKG\dsh\package.json:14-16,183-185`）。
- `dsh --profile acp`（`dsh acp` 是缩写，`PKG\dsh\src\args.ts:13,168`）。profile 是 `$DSH_HOME/profiles/<name>` 目录（package.json 的 `dsh.profile.bundles` + 用户 `cordis.patch.yml`，`PKG\dsh-app-boot\src\profile.ts:5-13,38-39`）。
- acp profile 模板 = `['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app']`（`PKG\dsh-official-bundles\src\bundles.ts:10-12`）。
- acp-app 插件注册零选项命令 `dsh --profile acp`，action 里 `exitOnStdinEnd(ctx,'acp-app.stdin')` + `ctx.provide('acpAppStartup',{accepted:true})`；acp 桥 `inject:[acpAppStartup]` 等到该服务才认领 stdio（`PKG\dsh-acp-app\src\index.ts:25-48`；`PKG\dsh-acp-app\cordis.patch.yml:11-20`）。
- 另有 `dsh headless "task"` 一次性任务模式（`PKG\dsh\src\args.ts:95`）与 `dsh-sdk-app`/`dsh-sdk-minimal` 包（`PKG\dsh\package.json:60-61`）——网关驱动的备选面，本文未展开（见 Q3 未证实项）。

### 1.3 传输与生命周期 [已核实]

- 生产传输 = **ndJSON over stdio**：`ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))`（`PKG\dsh-acp\src\index.ts:374-377`）；`config.stream` 仅测试注入（`:81-82`）。
- stdio 连接关闭 → `quiesce()` 关闭全部 session（`index.ts:394-433`）；stdin EOF → 进程有界退出（acp-app `index.ts:44`）。**一个 ACP 进程 = 一条 stdio 连接 = 一个客户端**；客户端断开即全量 teardown。

### 1.4 实现的 ACP 方法 [已核实]

服务端 onRequest/onNotification（`PKG\dsh-acp\src\index.ts:379-390`）：

| 方法 | 行 | 备注 |
|---|---|---|
| `initialize` | :179-193 | 返回 capabilities，见下 |
| `authenticate` | :195-197 | **no-op**，直接 resolve |
| `session/new` | :199-239 | 每 session 独立 cwd/mcpServers |
| `session/list` | :293-331 | 列 DSH_HOME 全部持久会话 |
| `session/resume` | :241-291 | cwd 必须与持久 header 一致 |
| `session/close` | :347-359 | |
| `session/setConfigOption` | :333-345 | 模型选择（model-control.ts） |
| `session/prompt` | :361-365 | 每 session 单 prompt 准入槽 |
| `session/cancel`（notification） | :367-370 | |

客户端方向：`session/update` 通知（`:124-132`）、`session/requestPermission` 请求（`:158-175`，**只有 allow-once / reject-once 两个一次性选项，从不推断持久授权**）。

**没有 `fs/read_text_file`、`fs/write_text_file`、`terminal/*`**：initialize 的 `agentCapabilities` 只声明 `mcpCapabilities:{http:true}`、`promptCapabilities:{image:按模型,audio:false,embeddedContext:false}`、`sessionCapabilities:{close,list,resume}`（`:186-190`），无 fs/terminal 能力，也没有对应 onRequest。文件/终端操作全部发生在**服务端 host 平面**（agent 工具），不暴露给 ACP 客户端。[已核实]

### 1.5 认证模型 [已核实]

- `authMethods: []`（`index.ts:191`），`authenticate` no-op（`:195-197`）。**无认证、本地信任**：谁能 spawn 进程并读写其 stdio，谁就是唯一客户端。没有任何 per-user 身份字段；ACP 层不做用户区分。

### 1.6 并发与每 session cwd [已核实 + 推断]

- 桥内 `sessions = new Map<SessionId, AcpSession>()`（`index.ts:102`）——**一个进程可并发持有多个 session**。
- `session/new` 校验 `cwd` 必须绝对路径、**拒绝 `additionalDirectories`**（`index.ts:509-518`）；`AcpSession.create → ctx.agents.create({ sessionId, meta:{cwd}, agentOptions, setup })`（`PKG\dsh-acp\src\session.ts:118-127`）。每 session 独立 cwd、独立 MCP 挂载（`session.ts:82-85`）。
- 每 session「one-prompt admission slot」（`session.ts:88-89` 注释）→ 同 session prompt 串行；**跨 session 是否真并行取决于 agent loop 调度**（Q6）。[并发 Map 已核实；并行度推断]
- `session/resume` 用 realpath 比较 cwd（`index.ts:254-256,520-529`），`origin==='subagent'` 不可 resume（`:251`）。

### 1.7 持久化：同一 DSH_HOME jsonl [已核实]

- 桥 `inject ['agents','llm','sessionPersistence','sessions']`（`index.ts:61`）；dsh-base 挂 `session-persistence-jsonl`，`root: !!js dshHomePath('sessions')`（`PKG\dsh-base\cordis.patch.yml:138-141`）→ 与 web 模式**同一 DSH_HOME、同一 `session.v4.jsonl.zstd` 布局**（seams §3.1）。
- `session/new` 后 `ctx.sessions.flush()` 物化空会话（`index.ts:230-231`）。
- `session/list` 直接 `persistence.list()` 遍历**全部**持久会话，仅按可选 cwd 过滤、排除 active/subagent（`index.ts:304-330`）——**没有用户维度**。网关若多用户共用一个 ACP 进程，必须自己按 cwd/sessionId 过滤 list/resume，DSH 不代劳。[已核实]

### 1.8 工具/预设：与 web 模式的差异 [已核实]

- **无 preset composition**：「the ACP bundle keeps the model-facing rows in the host plane, so this agent reads them from the global layer」（`index.ts:203-206`）；`composeAgent` 只装模型选择 + 请求的 MCP（`session.ts:82-85`）。要 roster 需部署方自行 join（注释指向 dsh-agent-preset-registry README）。
- 工具集 = dsh-base 挂载的 host 平面全套：`tool-fs`/`tool-fs-search`（base patch :296-303）、`tool-bash`(非 win32)/`tool-pwsh`(win32)（:281-287）、`tool-jobs`/`tool-web`/`tool-subagent`/`tool-workflow`/`tool-todo`/`tool-goal`/skill 等（:289-292,391-416,447-455,504-505）；沙箱与审批服务同在 base：`sandbox-local`/`sandbox-policy`/`bash-sandbox`(非 win32)/`pwsh-sandbox`(win32)/`approval`/`permission-presets`/`fs-sandbox`（:240-265,542-543）。
- 与 web 模式差异：ACP profile **不挂 webserver/connection/frontend/client UI**（base patch 全量 id 清单无此类行；web profile 另挂 dsh-web-app）；`session-title-llm`、`hmr` 被 acp-app patch 禁用（`dsh-acp-app\cordis.patch.yml:8-9,22-23`）；默认 `provider: deepseek-official / model: deepseek-v4-flash`（同文件 :18-20）；审批走 ACP 客户端 requestPermission 而非 Web 审批 UI。
- 结论：**ACP 模式 ≈ 无头 web 模式的核心 + 标准工具/沙箱**，不是精简工具集。工具平面约束原样继承（Q2）。[已核实]

### 1.9 Linux 无 GUI 运行 [已核实（平台开关）/ 推断（实跑）]

- base patch 平台开关：`bash-sandbox`/`tool-bash` 在 `process.platform !== 'win32'` 启用，`pwsh-sandbox`/`tool-pwsh` 在 win32 启用（:249-257,281-287）。ACP 纯 stdio、无 GUI/浏览器依赖；CLI 是 node>=24.9 进程。**可在 Linux 服务器无头运行**[推断：未在本机实跑 Linux]。

### 1.10 对「网关唯一 owner 客户端」假设的意义 [推断]

- ACP 让网关成为**唯一 stdio 客户端**，天然独占 owner 能力；多 session/多 cwd 由桥原生支持。身份平面「所有浏览器=同一 owner」的问题在 ACP 面**不存在浏览器**，但代价是：DSH 侧仍无 per-user 身份，list/resume/persistence 全共享，**按用户过滤完全是网关代码的责任**；工具平面（同 uid、沙箱档位）不因 ACP 改变。ACP 是「网关驱动 agent」的**正解候选**（比伪造 cookie 驱动 web RPC 更干净：无 HTTP 认证面、无 mux、stdio 即生命周期），但是否满足隔离要看 Q2/Q4。

## Q2. 每会话沙箱：只限写，读全盘 [已核实]

沙箱 profile 构建器（`PKG\dsh-sandbox-local\src\profiles.ts`，asar 精读）：

- **bwrap（Linux 首选）**：`--ro-bind / /`（整盘只读绑定）+ `--unshare-pid`；`workspace-write` 仅追加 workspace 可写根的 `--bind`（:16-23）。**读 = 全主机**。
- **Landlock（Linux 次选）**：`landlockGrantArgs({ readOnly: ['/'], readWrite })`，readWrite 仅 /dev/null（+workspace-write 时 /tmp 与 workspace 根）（:30-36）。**读 = 全主机**。
- **Seatbelt（macOS）**：`(allow default)(deny file-write*)` + workspace 写白名单（:53-59）。读默认放行。
- runner 链 linux: `['bwrap','landlock']`（`sandbox-local\src\index.ts:179`）；Windows ACL runner 有**按会话**的写授权（`materializeAclGrant(sessionId, workspaceRoot)`，index.ts:391-405,426-464），但生产目标是 Linux，不适用。
- **fs-sandbox（read/write/edit 工具的进程内围栏）只围栏写**：「adds only the per-call POLICY fence」，`read-only` 拒绝一切 mutation、`workspace-write` 按 writableRoots 放行写（`dsh-fs-sandbox\src\index.ts:4-8,20-23,160-161`）；读操作无路径围栏。
- 审批/permission-presets 管的是「是否允许执行」，不是「能读哪里」。

**结论**：per-session cwd + 沙箱档位**不能**把一个用户的 agent 限制在自己目录——写可以收住，**读收不住**（shell 与 read 工具全盘可读，含他人 workspace、DSH_HOME、`.credentials.yaml`）。工具平面隔离在默认机制下不成立。[已核实]

## Q3. 网关驱动面盘点与排序 [部分已核实]

| 面 | 形态 | 多会话 | 认证 | 评价 |
|---|---|---|---|---|
| **ACP**（`dsh --profile acp`） | ndJSON stdio，官方自动化面 | 一进程多 session、每 session cwd/mcpServers | 无（本地信任，网关独占） | **首选**：生命周期=stdio、无 HTTP 脆弱接缝（Q1 已核实） |
| **SDK-app**（dsh-sdk-app） | 「stdio JSON-RPC serving and process lifecycle over dsh-base」（package.json:3） | 未展开 | 同上推断 | 备选；方法面未核实 |
| **SDK-minimal**（dsh-sdk-minimal） | 「standalone minimal SDK profile bundle: JSON-RPC, one DeepSeek adapter, persistent shell, and JSONL sessions」（package.json:3） | 未展开 | 同上推断 | **精简引擎候选**：基线内存可能显著低于 full base；模型锁 DeepSeek、工具精简，需实测 |
| **headless**（`dsh headless "task"`） | 一次性任务：答完即退（dsh\src\args.ts:95） | 否（单任务） | 无 | 适合批处理，不适合长驻会话服务；0.3.0 已独立成 dsh-headless 包 |
| **web RPC**（owner cookie / API peer） | HTTP + mux | 多 session | cookie=owner（无用户维度） | 不推荐：seams §7 无公开契约接缝族，API peer 内存态 socket 关闭即撤销 |

推荐排序：**ACP > SDK-minimal（若内存敏感且接受精简工具/锁模型）> SDK-app > headless（批处理）> web RPC**。[排序为推断，依据各行已核实事实]

## Q4. 非 owner principal 路径：有实验先例，不是配置项 [已核实]

- 框架：`PrincipalMap` 内建仅 owner（feasibility 笔记引 typert-protocol types.ts:450-461）；`registerPolicy<K extends Exclude<keyof PrincipalMap,'owner'>>`（remote-access index.ts:153）；`allows()` 消费方实测 grep：**session-controller**（list/search/stream 按 session 过滤，index.ts:284,298,636,641）、**action-cards**（global，:351）；其余核心包（workspace-files/plugin-manager/settings/credentials/attachment/terminal）**未注册 policy、未调用 allows()**——非 owner 调它们要么被 decide() 的 no-allow 拒绝、要么根本无资源级过滤。[已核实 grep 全量]
- **实验先例 liveshare**（`dsh-experimental-liveshare`，rc.5 随包发行但默认 profile 不启用）：
  - 注册 `share-viewer` 非 owner 策略（share-host.ts:289-291；viewer-access-policy.ts:446）。
  - **按轮次收权**：viewer 发起的 turn 挂 confined 工具层，owner 自己的 turn 保留原生工具；归属判定存 Host 内存、不落会话日志（share-host.ts:293-312）。
  - view 档 = read/read_image/glob/grep/present + todo/skill/web_search/web_fetch + run_code，**每个调用声明的路径都对照授予的 workspace 校验**；write 档 = 再加受限 edit/write；**bash 拒绝**（README Session tiers 表）。
  - **已知逃逸口**：run_code(PTC) 按 owner 常驻文件策略跑，**可读写共享 workspace 之外**，官方明文警告「Share only with people you trust」（README:93；locales.ts:253）。
  - 依赖**单独部署的 Liveshare server**（OAuth/数据库/路由不在包内，README:12）；owner 经 OAuth 式短事务登录绑定 server 凭据。
- **结论**：「单进程内按身份收权工具」在 rc.5 **机制上已被证明可行**（liveshare 就是干这个的），但它是实验级、有 run_code 逃逸口、面向「分享会话给同事」而非「每用户独立工作区」。拿它做多用户 = 自研认证/按用户 workspace 授权/堵 PTC 口/补齐 server 组件，**是开发项目不是配置项**。[已核实+推断]

## Q5. 多 DSH_HOME / 多上下文：无门 [已核实]

`resolveDshHome`：显式配置 > `$DSH_HOME` > `~/.dsh`，注释明文「The harness keeps all user data under one root」（home-paths index.ts:124-137）；`dshHomePath` 全部 join 到该单根（:160-162）。无多根 flag、无一进程多 home 机制。「每用户独立 DSH_HOME 但共享进程」需改核心。[已核实]

## Q6. 内存/并发：未实测 [未证实]

已知：sessions Map 并发持有（Q1）、每 session 单 prompt 准入槽（串行同会话）、工具子进程按执行 spawn。未知：每会话增量 RSS（agent 上下文/投影/缓存）、跨 session 真并行度（agent loop 调度）、事件循环争抢、SDK-minimal 基线。**建议原型实测**：单进程 1/2/4 会话 PSS 对比 + 双会话并发 prompt 的时延干扰。

## 未证实项与建议原型

1. SDK-app/SDK-minimal 方法面与多会话能力（读包源码或起进程 initialize 探测）。
2. Q6 全部数字。
3. liveshare confined 层对 run_code 之外工具的路径校验是否覆盖 symlink/绝对路径绕过（读 fork-enforcement.ts/shared-tools.ts 细节）。
4. 0.3.0-rc.3 上以上接缝是否漂移（npm 已见 0.3.0 线，见 external 笔记）。
5. 原型：网关 + 单 ACP 进程双会话（两个 cwd），验证网关侧过滤与工具读越界实况。