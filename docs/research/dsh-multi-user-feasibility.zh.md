# DSH 多用户支持评估：原生能力、二次开发边界与推荐路线

> 日期：2026-12-02
> 评估对象：本机安装的 DeepSeek Harness **0.2.2-rc.5**（Desktop runtime，构建 commit `3f85d88`）
> 关联地图：[#22 DSH 内网服务器 v2：多用户空间隔离与管理员权限](https://github.com/Ar1-s/dsh_dev/issues/22)
> 性质：对既有研究（#25/#29/#31/#33/#34/#30）的汇总复核 + 对本机安装源码的逐条核对；不替代 #28 的正式规格。

## 0. 一句话结论

**DSH 0.2.2-rc.5 原生不支持多用户，也不存在“打开一个开关”的配置项。** 一个 DSH 进程只有一个 `owner` 身份、一个 `$DSH_HOME`、一份插件树；所有通过认证的浏览器都映射到同一个 owner。要满足“用户之间互相不可见”，隔离单位必须是**每用户一个 DSH 进程/容器 + 独立 `$DSH_HOME` + 独立 authority**。

**但这不意味着要改 DSH 核心。** 推荐路线是**平台层二次开发**：外面加登录网关、provisioner、Postgres、管理后台和插件策略，DSH 本体保持原样。真正需要 fork 核心的只有“单进程共享 + 核心多租户改造”这一条路，成本高且与“管理员不看对话”“插件故障隔离”等目标冲突，不建议作为 v2 第一版。

## 1. 原生能力核查（安装包源码）

源码根：`C:\Users\s0364\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\`（下称 `PKG\`）。

| 核查项 | 结论 | 证据（文件:行） | 关键事实 |
|---|---|---|---|
| 有没有多用户/租户/角色模型 | **没有** | `PKG\dsh-typert-protocol\src\types.ts:450-461` | `interface PrincipalMap { owner: { readonly kind: 'owner' } }`，唯一内建调用者身份是 `owner` |
| 授权是否区分人类角色 | **没有** | `PKG\dsh-api-remote-access\src\index.ts:199-222`、`:153`、`:235-244` | `if (principal.kind === 'owner' \|\| action === FOLLOW_ACTION) return ALLOW`；`registerPolicy<K extends Exclude<keyof PrincipalMap,'owner'>>` 只是“非 owner 身份的动作授权”，没有用户表/角色表 |
| 浏览器 cookie 是否携带用户身份 | **不携带** | `PKG\dsh-client-connection\src\browser-auth.ts:29-34` | v1 payload 只有 `{ version, authority, issuedAt, expiresAt }` |
| cookie 实际证明什么 | **只证明“持有该 authority 的 owner 密钥”** | `PKG\dsh-client-connection\src\browser-auth.ts:371-383` | HMAC 校验 + `payload.authority === 请求 authority`，没有 `userId`/`role` |
| 每个已认证浏览器是不是同一个 owner | **是** | `PKG\dsh-client-connection\README.md:49` | `ctx.connection.browserPeer` 被所有已认证浏览器连接共享，principal 是 owner |
| API 客户端是不是“第二个用户” | **不是** | `PKG\dsh-client-connection\README.md:51`；`PKG\dsh-client-connection\src\browser-auth.ts:335-338` | `/connect` 只创建新的 `PeerId`，principal 仍是 owner；v2 cookie 只多一个 `id: PeerId` |
| Web 服务器是否做服务器级认证/来源策略 | **不负责** | `PKG\dsh-host-webserver\README.md:132` | “No server-wide authentication or origin policy”，由各 route owner 自己实施 |
| 隔离单位是不是 per-user | **不是，是 per-process** | `PKG\dsh-home-paths\src\index.ts:126-137`、`:160-162` | 解析单一根：显式配置 > `$DSH_HOME` > `~/.dsh`；所有数据 join 到这个根 |
| 会话是否按用户分区 | **没有** | `PKG\dsh-session-persistence-jsonl\src\index.ts:93-111` | 一个 `root`，下面按 project/cwd 和 session 分目录，没有 user 维度 |
| 凭据是否按用户分区 | **没有** | `PKG\dsh-credentials-local\src\index.ts:61`、`:88-94` | `.credentials.yaml` 在 `resolveDshHome(...)` 下，一份文件含模型 key 与 cookie 签名密钥 |
| 附件是否按用户分区 | **没有** | `PKG\dsh-attachment-local\src\index.ts:177-181` | `join(dshHome,'attachments','v1')` |
| 工作区注册表是否区分用户 | **没有** | `PKG\dsh-workspace\src\index.ts:186-187`、`:215-236`；`PKG\dsh-storage-json\src\index.ts:22-36` | 方法只接收 `WorkspaceId`/`SessionId`/path；没有 principal 参数 |
| 配置/CLI 有没有多用户/登录开关 | **没有** | `PKG\dsh-client-connection\src\index.ts:96-110`；`PKG\dsh-web-app\src\startup.ts:26-42`、`:59-82` | `ConnectionConfig` 只有 `recovery`、`trustedHosts`、`cookieMaxAgeDays`、`maxRequestBodyBytes`；CLI 只有 `--host/--port/--public-url/--trusted-host/--tls-cert/--tls-key` |
| DeepSeek Platform 账号算不算本地用户 | **不算** | `PKG\dsh-deepseek-account\README.md:2`、`:12` | 那是外部平台登录，只把 `userId` 存进同一个本地凭据文件，不创建本地用户、不分区数据 |
| `dsh-authorization` 是否提供多用户授权 | **不提供** | `PKG\dsh-authorization\README.md:12` | 面向“人工引导获取凭据”，不是用户/角色系统 |

**结论：** cookie 证明的是**能力**（“这个客户端完成了 launch-token 交换，并持有该 host:port 的 owner 签名密钥”），不是**身份**。DSH 的请求链路里没有任何 per-user 身份可供授权判断。

## 2. 为什么“只用插件”也做不到多用户隔离

DSH 是 Cordis 插件树，插件确实能在宿主进程里注册路由、Peer、工具和 UI。但：

- 插件与 DSH 核心在**同一个 Node 进程**内运行，能读同一份 `$DSH_HOME`、同一份 `.credentials.yaml`、全部 session 文件；插件自己的“租户过滤”不是安全边界。
- `PrincipalMap` 可以被 in-process Host 代码扩展，但“principal 由进程内代码设置，线上请求没有字段能设置它”（`PKG\dsh-typert-protocol\src\types.ts:472`）；要让每个用户拿到不同 principal，仍然需要每用户一个进程。
- 插件崩溃/未捕获异常是进程级 fatal，一个用户的问题会带走所有用户。
- 原生 `/api/pluginManager/*` 对 owner 直通，插件里的 `X-Admin-Token` 只是插件内部策略，不是 DSH 权限边界。

所以，**插件层可以实现“多用户前台”的外观，但不能实现“用户之间互相不可见”的安全边界**。真正的边界只能在进程/容器/OS 层。

## 3. 三条路线对比

| | A 每用户独立容器（推荐） | B 每用户独立进程 | C 共享进程 + 核心多租户改造 |
|---|---|---|---|
| 运行单元 | 一个容器/用户 | 一个 systemd unit/用户 | 一个 DSH 进程 |
| `$DSH_HOME` | 每用户命名卷 | 每用户 `/home/<u>/.dsh` | 所有人同一个 home |
| authority | 每用户端口或子域；DSH 仍是单 owner | 每进程一个 authority；同 host 下 cookie 不按端口隔离 | 单 authority；必须新增 principal/租户 |
| 对话隔离 | 强：独立 home/session 文件，其他容器不挂载 | 强：独立 home + `0700` | 弱：同 home，插件可读全部 |
| 工作区隔离 | 强：每容器只挂自己的目录 | 中强：目录权限/ACL | 弱：应用层路径授权 |
| 凭证隔离 | 中强：每 home 一份 | 中强：同上 | 弱：一份凭证全员可用 |
| 插件隔离 | 强：每容器一份 profile | 中强：每进程一份 | 弱：一份 profile，崩溃全挂 |
| 资源隔离 | 强：Docker cgroup | 中强：systemd cgroup | 弱：应用层限流 |
| 是否改 DSH 核心 | **否** | **否** | **是**（principal/authz/session/workspace/credential/plugin 作用域） |
| 结论 | v2 第一版 | 条件性备选 | 不建议 |

A 的已验证据：

- #30 原型 `prototype/multi-user-gateway` @ `75b0905`：平台登录 → 302 到每用户端口 → token 换 `dsh-auth-*`；alice/bob 互打对方端口 401；WebSocket `/api/remote.mux` 101；15/15 通过。
- #25 容量实测：单实例 idle 425–435 MiB；首启 18–27 s，热启 7–8 s；5 并行首启 116 s、热启 50 s。
- #25 容量下限：10 并发 8 vCPU/32 GiB/256 GB SSD；50 并发 16 vCPU/128 GiB/512 GB–1 TB SSD。
- 当前内网机 `10.10.4.71`：31.1 GiB RAM，可用 15.7 GiB，**10–20 并发可行，50 并发不够，100 idle 不可行**。

B 只在“IT 明确禁止 root 等价 Docker API，且接受较弱隔离”时成立；C 要把单 owner、单 home、单插件树的假设全部拆掉，工作量远大于 A/B，而且仍然解决不了单进程插件故障域。

## 4. 平台层二次开发清单（A 方案）

这不是“改 DSH”，而是“在 DSH 外面做一层平台”。按依赖顺序：

1. **登录网关**
   - 本地账号/密码（Argon2id）、平台 session、登录限速/锁定。
   - 登录后 302 到该用户的 DSH 端口/子域，由 DSH 自己签发 `dsh-auth-*`；网关不读、不注入、不保存 DSH 签名密钥（A 方案的关键优势）。
   - 按路径/方法拒绝普通用户访问 `/api/pluginManager/*`、`/api/admin/plugins/*`、`/plugins/events`。
2. **运行时 provisioner**
   - 创建/启动/停止/升级/删除每用户容器；分配端口或子域；挂载独立 `$DSH_HOME` 卷与 workspace 子目录；设置 cgroup 限额；健康检查。
   - 用户容器不挂 Docker socket；provisioner 用固定模板，不接受用户可控参数。
3. **Postgres 数据层**
   - 8 张核心表：`users`/`roles`/`user_roles`/`sessions`/`workspaces`/`instances`/`plugin_policy`/`audit_events`；3 张辅助：`login_challenges`/`login_attempts`/`instance_credentials`（#29）。
   - **DSH 对话历史不入 Postgres**；`workspaces.root_path` 与 `instances.dsh_home_path` 分离，这是“管理员看文件、不看对话”的存储层边界。
4. **管理后台**
   - 用户/角色/工作区元数据；管理员可浏览/管理 workspace 文件，但**不挂 `$DSH_HOME`、不持 DSH cookie、不代理 session API**。
   - 文件浏览必须自己做 `realpath` + 根 allowlist + symlink/junction 检查；不能直接转发 `workspaceFiles.read`（它允许 workspace 外绝对路径）。
5. **插件策略**
   - 插件状态在 per-profile 文件（`cordis.patch.yml` / `package.json`），没有中央状态；管理员改每个实例的 profile。
   - 普通用户拒绝靠网关拦路径 + 网络隔离，不能靠 DSH 内置 RBAC。
   - 即时 fan-out 需要控制面持 owner 会话，与“管理员不看对话”有结构性张力；优先“下次启动/文件同步”fan-out。
6. **TLS / PWA**
   - HTTP 只用于受控内网开发；生产必须 TLS（密码/session 明文是硬风险）。
   - 公网 CA 不能给内网 IP 签证书；零手工只有 MDM 推根证书或公网域名 + ACME DNS-01（#32）。
   - 换 origin（端口/TLS 终止点/域名）会换 DSH authority，已安装 PWA 要重装并重新登录。
7. **运维**
   - 每用户 workspace 配额（宿主文件系统需支持 project quota；当前 ext4 未开）、备份/恢复、审计保留期、镜像升级与回滚。

**明确不要做：**

- 不要代理 `workspaceFiles.read/readBytes/stat` 给管理端或普通用户；它会读 workspace 外的绝对路径。
- 不要把共享模型 API key 放进每个用户 home；用每用户 key 或服务端 LLM 代理。
- 不要用 `$DSH_HOME/cordis.patch.yml` 或 `--patch` 当插件策略；它优先级高于 profile patch，会让管理 API 返回 `overridden`。
- 不要在 Caddy 显式 `header_up Host`；会丢端口，导致 DSH authority/Origin 不匹配 403。

## 5. 风险与未决项

- **升级脆弱**：cookie `v1` 格式、credential record key、`/api/pluginManager/*`、静态 fallback 的 path join、`/api/remote.mux`、session v4、workspace domain v2 都不是公开契约；rc.5 行号会随构建变化。建议锁版本 + 升级前跑回归。
- **Windows ACL**：rc.5 在 Windows 上不校验 `.credentials.yaml` 的 0600；生产用 Linux，secret 不能放用户共享目录。
- **普通用户边界**：rc.5 没有普通用户；原生 Plugins 页也不能靠 DSH 权限隐藏（在 `PROTECTED_PLUGINS` 中），要么网关拦，要么自定义 `dsh-web-app` bundle/改核心。
- **管理员“不看对话”是拓扑边界，不是 UI 隐藏**：管理面不挂 `$DSH_HOME` 才是硬边界。
- **容量**：当前机器只能 10–20 并发；50 并发需加内存/独立机；启动风暴要预热/限流。
- **未决**：TLS 终止点、模型 key 共享方式、workspace 配额、管理员写权限、插件 fan-out 是否即时、是否要求 HA/零停机。这些是 #23/#24/#26/#28/#35 的输入。

## 6. 建议

1. **如果需求是“多个同事都能用，但彼此信任、共享一切”**：一个 DSH 实例技术上可用，但所有人都是 owner，能看全部 session、装插件、读凭据；这不算安全的多用户，只适合小范围可信试点。
2. **如果需求是“用户之间互相不可见 + 管理员看文件不看对话 + 只有管理员能启停插件”**：走 A 方案，平台层二次开发，不改 DSH 核心。先按 10–20 并发做，warm pool + 上限；50 并发先加 RAM/独立机。
3. **如果公司强制“一个进程/一个端口服务所有人”**：只能走 C，fork 核心改 principal/authz/数据作用域；工期和升级风险都显著更高，且“管理员不看对话”只能退化为政策+审计，不建议。
4. **下一步**：先收口 #23（管理员权限边界），再做 #36（每用户运行时生命周期原型），补 #35（生产前 TLS 门禁）、#26（插件语义）、#24（账号生命周期），最后合拢 #28 规格与 #27 里程碑。

## 7. 来源

- 本机安装源码：`C:\Users\s0364\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\`（0.2.2-rc.5；上表逐条标注行号）。
- 既有研究（分支/worktree，main 未合并）：
  - `research/dsh-rc5-seams.md` @ `f6a8a8d`（#34）
  - `research/multi-user-isolation.md` @ `19d28df`（#25）
  - `research/multi-user-data-model.md` @ `0f90479`（#29）
  - `research/admin-workspace-file-access.md` @ `7d235ca`（#31）
  - `research/plugin-policy-fanout.md` @ `5f045d3`（#33）
  - `research/tls-pwa-intranet-ip.md` @ `80dd41e`（#32）
- 原型：`.prototype-worktrees/multi-user-gateway`，分支 `prototype/multi-user-gateway` @ `75b0905`（#30，15/15 通过）。
- 交接报告：`docs/handoff/2026-11-30-v2-multi-user.zh.md`。
