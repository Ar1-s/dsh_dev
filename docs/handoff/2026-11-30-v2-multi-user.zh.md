# DSH 内网服务器 v2 交接报告

> 日期：2026-11-30  
> 状态：wayfinder 规划完成；v2 尚未实现；14 个子票中 7 个已关闭；#30 网关原型已验证；#23 已认领、待收口。  
> 地图：[#22 DSH 内网服务器 v2：多用户空间隔离与管理员权限](https://github.com/Ar1-s/dsh_dev/issues/22)  
> 本会话按用户要求停止推进；下一会话从 #23 收口开始。

## 0. 一句话结论

v2 的技术路线已经收敛为：**每用户一个独立 DSH 容器 + 每用户端口作为 authority + 平台网关只做登录和跳转、浏览器直持 DSH 自己的 cookie**；用户数据用独立 Postgres 实例（容器镜像）；管理员通过独立 `/admin` 管用户、工作区和插件，但看不到任何人的对话；普通用户的插件操作在网关按路径拒绝。当前缺的不是研究，而是把 #23/#36/#35/#26/#24 收口后合拢成 #28 规格与 #27 里程碑。

## 1. 目标与硬约束

用户目标（m00002，关键诉求保留）：

- 多用户之间的空间隔离：新用户创建时拥有自己的 workspace；不同用户的工作区和对话互相不可见。
- 身份/用户数据放在数据库镜像里，直接布在容器内；不再走“手动安装证书”的旧模式。
- 管理员界面要权限控制：**当前版本管理员不能看其他用户对话**，但可以管理工作区。
- **只有管理员**能对插件做全局启停；普通用户的插件操作直接拒绝。
- 规模基线：100+ 账号，并发 10–50；入口为内网 IP；用户答案为“先按每用户端口”。

已确认的产品输入：

- Postgres 容器作为用户/角色/会话存储。
- 管理员创建账号；v1 工作区归首个管理员。
- 管理员可浏览/管理用户工作区文件；不看对话正文。
- 传输层选 A：**HTTP 开发，TLS 作为上线门禁**；HTTP 只用于受控内网开发/验收，生产前必须补 TLS。
- 认证只做本地账号/密码，不接 SSO/LDAP/MDM/公司 CA。

## 2. 已定决策（地图 Decisions so far）

### 2.1 隔离拓扑：A（每用户独立容器）

来源：[#25 评估多用户隔离拓扑与部署平台](https://github.com/Ar1-s/dsh_dev/issues/25)，笔记 `research/multi-user-isolation.md`，branch `research/multi-user-isolation`，commit `19d28df`。

- A：每用户独立 DSH 容器 + 独立 authority + 浏览器直持该实例的 `dsh-auth-*` cookie；用户容器不挂 Docker socket，由独立 provisioner 用固定模板管理。
- B：每用户独立进程（共享 OS 账号）只在禁止 root 等价 Docker、且接受较弱隔离时备选。
- C：共享进程 + DSH 核心多租户改造，在 rc.5 上不成立（单 owner、单 `$DSH_HOME`、单进程插件树）。
- 实测：单实例 idle 425–435 MiB；首启 18–27 s，热启 7–8 s；5 并行首启 116 s、热启 50 s。
- 容量下限：10 并发 8 vCPU/32 GiB/256 GB SSD；50 并发 16 vCPU/128 GiB/512 GB–1 TB SSD；单台 Linux Docker 足够 10–50 并发，K8s 仅多节点/HA/已有平台时上，Swarm 不推荐。
- A 下控制面不需要 `instance_credentials`；插件 fan-out 只挂 `profiles/` 子卷或独立 sidecar，不挂 sessions/credentials。

### 2.2 TLS/PWA：公网 CA 不能签内网 IP

来源：[#32 内网 IP 访问下的 TLS/PWA 可行路径](https://github.com/Ar1-s/dsh_dev/issues/32)，笔记 `research/tls-pwa-intranet-ip.md`，branch `research/tls-pwa-intranet-ip`，commit `80dd41e`。

- 公网 CA 不能为私有 IP 签证书（CABF 2015-11-11 起；Let's Encrypt IP 证书只对公网 IP、160 小时、http-01/tls-alpn-01）。
- 手机零手工只有两条：MDM/Configurator 推根证书，或公网域名 + ACME DNS-01 + split DNS。
- Caddy internal CA 不能挂到公司根下；只能静态 PEM + reload、`issuer acme`、`get_certificate http` 或 Tailscale。
- iOS 手动装根证书还要打开 full-trust；Android 平台应用默认不信用户 CA，Chrome 114+ 的 verifier 可能信，需真机验证。
- HTTP 降级会破坏 Service Worker、Chrome 安装和 `Secure` cookie；当前 Caddyfile 会给所有 cookie 补 `Secure`。
- 如果 origin 变了（换端口/换 TLS 终止点/换域名），已安装的 PWA 要重装并重新登录。

### 2.3 管理员文件面：只看 workspace，不碰 DSH_HOME

来源：[#31 管理员文件浏览与工作区隔离边界](https://github.com/Ar1-s/dsh_dev/issues/31)，笔记 `research/admin-workspace-file-access.md`，branch `research/admin-workspace-file-access`，commit `7d235ca`。

- “对话不可视”靠拓扑，不靠 UI 隐藏：管理面独立容器只挂 workspace 根，不挂 DSH_HOME、不持 DSH cookie、不代理 session API；启动/CI 断言挂载，出现 DSH_HOME 直接拒绝。
- 拓扑：共享 workspace 根 + 每用户子目录（host bind，或一个 volume + volume-subpath）；用户容器只挂自己的子目录；每用户独立 volume 在 100+ 用户时会让管理端/备份/配额/onboarding 去枚举 Docker 对象，不推荐。
- 读容器常开 `:ro`；写容器默认关闭，只允许 `_admin-uploads/`、`_admin-trash/`、restore；不静默覆盖。
- 路径安全：`openat2` fd-relative + `RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS`；`realpath` + 前缀有 TOCTOU。本地测试已验证：用户建 `alice/evil -> /secret` 可让管理端读到 workspace 外；`:ro` 不阻止读。
- 管理员服务用 uid/gid 1000；DSH 文件 0600；不要 `DAC_OVERRIDE`，不要 daemon 级 userns-remap。
- 配额：project quota（每用户 project id，blocks + inodes）；`du` 只能报告。审计 JSONL 默认只记元数据，读和拒绝都记；内容操作 fail-closed；审计目录独立，最好 hash chain/远端镜像。
- 待 #23/#28 收口：管理员写/删权限；per-admin 身份/RBAC；配额值；审计/备份保留期；#34 的 DSH 导出会话/工作区内部目录问题。

### 2.4 插件全局开关：状态在 profile 文件，不在 DB

来源：[#33 插件全局开关的 fan-out 机制](https://github.com/Ar1-s/dsh_dev/issues/33)，笔记 `research/plugin-policy-fanout.md`，branch `research/plugin-policy-fanout`，commit `5f045d3`。

- 插件状态是 profile 文件状态：行开关写 `profiles/<name>/cordis.patch.yml`，bundle 选择写 `package.json` 的 `dsh.profile.bundles`；没有中央状态，没有 desired/actual 分离。
- 每个用户 profile 必须独立可写；`prepareProfile()` 每次启动重写 `cordis.yml`，共享只读 profile 启动就失败；共享可写又没有管理员边界。
- 即时 fan-out 可行，但 owner session 是第一道门：`/api/admin/plugins/*` 是 Connection exact Fetch 路由，非 owner 在 handler 前就 403；`X-Admin-Token` 只是第二道。
- 控制面必须持有每实例 owner 会话（sidecar/agent 或捕获 launch token -> cookie）；API 幂等（重复 toggle 返回 `changed:false`）；结果 `applied`/`restart-required`/`overridden`/`failed`/`cancelled`；无跨实例事务；`overridden` 不是成功；回滚只能补偿 toggle + 重写 policy。
- 下次启动收敛：中央 policy 表 + 启动前渲染每个 profile 的 `cordis.patch.yml`；**不要**用 `$DSH_HOME/cordis.patch.yml` 或 `--patch` 当 policy（优先级高于 profile patch；admin API 写 profile patch；会返回 `overridden`）。
- 普通用户拒绝不能靠 DSH 内置 RBAC：rc.5 只有 owner/non-owner，每个已登录浏览器都是 owner；网关必须按路径/方法拦 `/api/pluginManager/*` 和 `/api/admin/plugins/*`，再加网络隔离 + admin token。
- 原生 Plugins 页在 `PROTECTED_PLUGINS` 中，受支持的 toggle 返回 409；要“完全隐藏”必须自定义 `dsh-web-app` bundle 或改核心。
- 没有全局原子时刻：状态机要区分 `applied`/`pending_restart`/`partial`/`unreachable`/`rollback_partial`；超时先重新 GET 再决定。中央审计是权威；现有实例 JSONL 缺 request id、instance id、人类管理员身份、拒绝记录。

### 2.5 用户/角色/会话数据模型

来源：[#29 Postgres 用户/角色/会话模型与安全基线](https://github.com/Ar1-s/dsh_dev/issues/29)，笔记 `research/multi-user-data-model.md`，branch `research/multi-user-data-model`，commit `0f90479531506e7bf9f3eed40a679f24a5ea2b13`；DDL 已在 `postgres:19-alpine` 验证（digest `sha256:cac45fb483caee3668946088a1c0532db89d5285c28dbfeac889b4068296e06f`）。

- 8 张核心表：`users`/`roles`/`user_roles`/`sessions`/`workspaces`/`instances`/`plugin_policy`/`audit_events`；3 张辅助：`login_challenges`/`login_attempts`/`instance_credentials`。
- DSH 对话历史不入 Postgres；`workspaces.root_path` 与 `instances.dsh_home_path` 分离，是“管理员看文件、不看对话”的存储层边界。
- 密码 Argon2id `m=19456 KiB, t=2, p=1`；会话 256-bit CSPRNG，DB 只存 SHA-256；cookie `__Host-dsh_sid`，Secure/HttpOnly/SameSite=Strict/Path=/，30 分钟 idle / 8 小时 absolute。
- 纯 HTTP 下 `Secure`/`__Host-` 不成立，TLS 是硬约束；v1 的 90 天 `dsh-auth-*` 必须全局失效。
- 首个管理员只在 `users` 为空时创建：事务 + `pg_advisory_xact_lock` + 唯一部分索引；不设默认密码。
- DSH token/cookie 默认不存；每用户 authority 优先；`instance_credentials`（AES-256-GCM）只在单源反代 B 方案需要。
- 停用/改密/改角色要 bump `session_epoch`；删除用 30 天墓碑 + workspace `pending_purge`；插件管理员专属，普通用户 403 + denied 审计。

### 2.6 DSH 0.2.2-rc.5 的接缝

来源：[#34 摸清 DSH 0.2.2-rc.5 的认证、会话、工作区与插件可注入点](https://github.com/Ar1-s/dsh_dev/issues/34)，笔记 `research/dsh-rc5-seams.md`，branch `research/dsh-rc5-seams`，commit `f6a8a8d`（base main `6f4d481`）。

- launch token 每进程随机（`browser-auth.ts:24,63-69`），没有 env/flag/config；持久登录靠 `$DSH_HOME/.credentials.yaml` 的 `client-connection/browser-session` 32B secret。
- cookie 格式 `v1.<b64url(JSON)>.<b64url(HMAC-SHA256)>`，名字 `dsh-auth-<sha256(authority)>`；authority 由 Host（HTTP 带端口）或 origin（HTTPS）决定；默认 30 天；没有 Domain、没有 logout、没有服务端 session 列表。
- 网关可以离线代签 cookie；实测 `GET /` 200、`listPlugins` 200、`/api/remote.mux` 101；同一 cookie 换错 Host 401，evil Origin 403，无 cookie 401。代签等于持有 owner 能力，secret 要按最高敏感度保护。
- rc.5 没有普通用户：所有有效浏览器 cookie 都是 owner；原生 `/api/pluginManager/*` 不认 `X-Admin-Token`，任何 owner cookie 都能绕过 admin 插件直接 `setPluginEnabled`/`installBundle`/`removeBundle`。普通用户拒绝只能在网关。
- 隔离单位：每用户独立 DSH_HOME + 进程 + OS 账号/容器；sessions/storages/attachments/credentials 都在 DSH_HOME，不在 workspace；只分 DSH_HOME 不做 OS 隔离，agent 的 shell/文件读仍可跨用户。
- 单源前缀反代可行：必须剥 `/ui` 前缀，Host 保留或改写，Origin 与 DSH authority 一致，WebSocket `/api/remote.mux` 必须转发；`SameSite=Strict` 使外部 IdP 首次跳回不带 cookie。
- `workspaceFiles.read/readBytes/stat` 允许 workspace 外绝对路径；管理端不能直接转发，必须 realpath + 根 allowlist + symlink/junction 检查；永远不要把 DSH_HOME 或其父目录注册成 workspace。
- `/plugins/events` 未认证，泄露插件图；网关应 deny。rc.5 没有 Service Worker；file-bridge 只有 spec，未实现。

### 2.7 #30 原型：每用户端口基线

来源：[#30 网关与每用户 authority 原型](https://github.com/Ar1-s/dsh_dev/issues/30)，branch `prototype/multi-user-gateway`，commit `75b0905`。

- A（每用户端口）作为内网 IP 无 DNS 的 v2 基线：平台网关登录后 302 到 `http://<server-ip>:<port>/?token=...`，浏览器直持该端口 DSH 的 `dsh-auth-*`；网关不持 DSH secret、不跨用户注入。
- 15/15 检查通过：alice/bob 平台登录；跳 38091/38092；token exchange 得到 `dsh-auth-*`；root 200；index 带 manifest；静态资源 200；alice cookie 打 bob = 401，bob 打 alice = 401；WS `/api/remote.mux` 101；manifest 200 `application/manifest+json`。
- Caddy 默认保留 Host；显式 `header_up Host` 会把端口弄丢，导致 Origin 不匹配 403；不要加。
- launch token 在 DSH 进程生命周期内可重复 exchange；重启才失效。
- 原型是 loopback；生产要把 `127.0.0.1` 换成服务器 IP，更新 `DSH_TRUSTED_HOST`、Caddy bind/publish、网关 redirect；100+ 用户要端口分配器，不能手写 Caddy block。

## 3. 2026-11-30 新增决策

### 3.1 传输层 A

- 用户拍板：HTTP 开发，TLS 作为上线门禁。
- 当前 v2 开发/验收在受控内网用 HTTP；生产前必须补 TLS（自签/公司 CA/现有反代/公网 ACME 任一），否则密码与 session 明文。
- 公司 CA/MDM/内网 DNS 不再是当前开发阻塞项；[#35](https://github.com/Ar1-s/dsh_dev/issues/35) 保留为“生产前 IT 确认清单”，不阻塞 #23/#36。
- 纯 HTTP 下 `__Host-dsh_sid`/`Secure` 不成立；#28 的威胁模型必须显式写这个风险，不能默认忽略。

### 3.2 认证：本地账号/密码

- 管理员创建账号、重置密码、停用/启用、分配角色；不接 SSO/LDAP/MDM/公司 CA。
- 密码 Argon2id；登录限速/锁定；会话 8 小时过期；操作审计。
- 管理员与普通用户都走平台登录；普通用户不接触 DSH owner token。

### 3.3 管理员文件权限

用户确认（2026-11-30）：

- 只读：列表/预览/下载；管理端 `:ro` 挂载 workspace 根，不挂 DSH_HOME；每次访问记审计。
- 受控写入：上传到 `_admin-uploads/`、移入 `_admin-trash/`、恢复；不直接覆盖用户原文件；路径固定、可审计、可恢复。
- 不选“完整删除/重置工作区”；v2 默认关闭。
- 配额：当前 `10.10.4.71` 的 ext4 未开 project quota，只做展示/告警，不承诺硬配额。

### 3.4 管理员界面与角色

- 独立 `/admin` 页；原生 Plugins 页不是管理入口；移动端可用。
- 管理员看不到用户会话列表/标题/正文；只看用户/工作区元数据（最后活跃、配额、审计）。
- 建议 v2 最多 2 个管理员账号，不做复杂 RBAC；**此条仍待 #23 收口确认**。
- per-admin 账号与审计；`X-Admin-Token` 不再作为人员身份（它是全实例共享静态值，只记 token 指纹，无法区分人/单独撤销）。
- 普通用户插件操作在网关拒绝；只有管理员可全局启停插件。

## 4. 内网服务器 10.10.4.71 只读调研

方法：用用户提供的 root 凭据登录；只跑查看命令，没有改配置、没有重启、没有在服务器上装包；root 凭据未写入任何文件。  
脚本：`.cache/server-survey.sh`、`.cache/server-survey2.sh`（本地，只读）；通过临时 `caddy:2.10-alpine` 容器 + `sshpass` 执行。

| 项 | 实测 |
|---|---|
| 主机 | `node2`，Ubuntu 22.04.5，kernel 5.15.0-204-generic，i7-12700 12C/20T，31.1 GiB RAM（已用 15.5，可用 15.7），swap 8G |
| 磁盘 | `/dev/sda2` ext4 468G，94G free（79%）；`/data` `/dev/sdb` ext4 916G，738G free（16%）；均 `rw,relatime` |
| Docker | 29.2.1，overlayfs，Docker Root Dir `/var/lib/docker` 在 `/` |
| 现有负载 | big data node01/02/03、`postgres_db`（5432）、devplatform-managed-postgres、devplatform-pilot-pg、Milvus/attu；**没有 DSH** |
| 网络 | `10.10.4.71/22`，gw `10.10.7.254`；DNS 只有 `218.104.111.114`、`114.114.114.114`，无内网 DNS/搜索域 |
| 端口 | 80 = `devplatform-http`；443 关闭；38000–38999 全空闲；大量 big data/devplatform 端口开放 |
| TLS/CA | 无 Caddy；`/etc/ssl/certs` 只有标准公网 CA bundle，无公司 CA |
| 配额 | ext4 features 不含 project/quota；`xfs_quota` 报 foreign fs；未启用 project quota |
| 安全 | ufw/firewalld 未启用；root 密码 SSH 对 `0.0.0.0:22` 开放；5432 对 `0.0.0.0` 暴露；Docker socket root:docker |

容量结论：

- 10 并发约 4.3–4.4 GiB，当前可用 15.7 GiB，**10–20 并发可行**；
- 50 并发约 21–22 GiB，**超过当前可用内存**；
- 100 个 idle 约 42–44 GiB，**不可行**；
- 建议 v2 先按 10–20 并发做 warm pool + 上限，或加 RAM/独立机；DSH 数据卷放 `/data`，不要放 `/var/lib/docker`（根盘只剩 94G）。
- 这台机是共享机，上 DSH 要和 big data/devplatform/MES/daily-report 争资源；生产最好独立机或至少 cgroup 限额。
- 已有多个 Postgres（5432、15493、15494）都属于现有业务，DSH 用户库应独立，不要混用生产库。

安全提醒：

- root 密码已在聊天里出现过，且 22 端口对 `0.0.0.0` 开放、无防火墙；建议后续换密码或限制源 IP。
- 上 v2 前至少限制管理入口源 IP；不要把 5432 继续裸奔到整个内网。

## 5. #30 原型（可运行）

位置：`D:\dsh_dev\.prototype-worktrees\multi-user-gateway`  
分支：`prototype/multi-user-gateway`，commit `75b0905`  
文件：`compose.yml`、`caddy/Caddyfile`、`caddy/srv/manifest.webmanifest` + icons、`gateway/server.mjs`、`start.ps1`、`stop.ps1`、`test.mjs`、`README.md`、`.gitignore`（忽略 `runtime/`）。

启动：

```powershell
cd D:\dsh_dev\.prototype-worktrees\multi-user-gateway
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\start.ps1
```

- 网关 `127.0.0.1:38090`；alice 的管理员端口 `38091`，bob 的普通用户端口 `38092`。
- `start.ps1` 会 `docker compose up -d --wait`，从 `docker logs dsh-proto-<user>` 抓 `token=...`，写 `runtime/tokens/<user>.token`，再启动网关。
- 测试跑 `test.mjs`（15 项）；当前 15/15 PASS。
- 停：`powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\stop.ps1`（杀网关 PID + `docker compose down -v --remove-orphans`）。

限制：

- 端口写死为 38090/38091/38092；生产要端口分配器。
- loopback 原型；生产要换服务器 IP、`DSH_TRUSTED_HOST`、Caddy bind/publish、网关 redirect。
- 网关目前是内存 session；生产要落 Postgres（#29）。
- 没有接 Postgres、没有接管理员文件面、没有插件 fan-out；这些是 #23/#36/#28 的工作。

## 6. 研究笔记索引

| 票 | 笔记 | branch | commit | 结论一句话 |
|---|---|---|---|---|
| #32 | `research/tls-pwa-intranet-ip.md` | `research/tls-pwa-intranet-ip` | `80dd41e` | 公网 CA 不能签内网 IP；零手工只有 MDM 推根或公网域名 + ACME DNS-01 |
| #31 | `research/admin-workspace-file-access.md` | `research/admin-workspace-file-access` | `7d235ca` | 管理面独立容器只挂 workspace，不挂 DSH_HOME；`openat2` + 审计；写权归 #23 |
| #33 | `research/plugin-policy-fanout.md` | `research/plugin-policy-fanout` | `5f045d3` | 插件状态在 profile 文件；即时 fan-out 要 owner 会话；普通用户拒绝靠网关 |
| #29 | `research/multi-user-data-model.md` | `research/multi-user-data-model` | `0f90479` | 8+3 表；Argon2id；`__Host-dsh_sid`；HTTP 下 Secure 不成立 |
| #25 | `research/multi-user-isolation.md` | `research/multi-user-isolation` | `19d28df` | A 每用户容器 + authority；容量 10–50；不挂 Docker socket |
| #34 | `research/dsh-rc5-seams.md` | `research/dsh-rc5-seams` | `f6a8a8d` | rc.5 单 owner、cookie 可代签、`workspaceFiles.read` 绝对路径、原生插件绕过 token |

笔记都在对应 branch/worktree；main 未合并、无 PR。读取：

```powershell
git show research/dsh-rc5-seams:research/dsh-rc5-seams.md
```

（其他笔记同理，路径在表里。）

## 7. 地图与票状态

地图 [#22](https://github.com/Ar1-s/dsh_dev/issues/22)：14 个子票，7 关闭、7 开放。

已关闭：

- #32 TLS/PWA
- #31 管理员文件边界
- #33 插件 fan-out
- #29 数据模型
- #25 隔离拓扑
- #34 DSH 接缝
- #30 网关原型

开放：

- #23 管理员界面与权限边界（已认领，待收口）
- #36 每用户 DSH 运行时生命周期原型
- #35 与 IT 确认 CA/DNS/网络与服务器规格（现在只保留生产前 IT 清单）
- #26 插件全局开关的产品语义
- #24 账号生命周期与 v1 迁移
- #28 合拢 v2 规格与验收清单（被 #35/#24/#26/#23/#36 阻塞）
- #27 产出 v2 实施拆分与里程碑（被 #28 阻塞）

当前 frontier（可接）：#36、#35、#26、#24；#23 已认领。  
地图 Decisions so far 有 7 条；最新评论记录了 A、管理员文件权限、交接报告路径。

## 8. 下一会话建议

1. **先收口 #23**：确认“最多 2 个管理员、无复杂 RBAC”；补权限矩阵、管理员 UI 页面清单、不可见验收用例；然后 close #23。
2. **#36 运行时原型**：端口分配器、warm pool、每用户 cgroup 限额、启动/停止/健康检查、Postgres 记录 `instances`；按 10–20 并发设计，50 并发先加 RAM/独立机。
3. **#35 生产前 TLS 门禁**：HTTP 开发可继续；上线前选自签/公司 CA/现有反代/公网 ACME，并确认证书装反代还是 DSH、公开路径、防火墙/源 IP。
4. **#26 插件语义**：即时 vs 下次启动、失败回滚 vs 重试、用户提示、按用户/组例外、原生 Plugins 页隐藏 vs 只读。
5. **#24 账号生命周期**：删除保留期、会话时长/记住我/MFA、密码重置投递、角色模型、v1 数据迁移。
6. **#28 规格**：把以上合成 v2 规格 + 验收；然后 **#27** 实施拆分。

## 9. 风险与坑（接手必读）

- **rc.5 没有普通用户**：任何有效 `dsh-auth-*` cookie 都是 owner；普通用户插件拒绝只能在网关按路径拦。`X-Admin-Token` 不能当人员身份。
- **不要代理 `workspaceFiles.read`**：它允许 workspace 外绝对路径；管理端必须自己做 realpath + 根 allowlist + symlink/junction 检查。
- **Caddy 不要显式 `header_up Host`**：会丢端口，DSH authority/Origin 不匹配 403；默认保留 Host 即可。
- **launch token 在进程生命周期内可重复 exchange**：原型测试确认；生产网关要限制 token 文件权限/一次性使用策略，或至少接受这个窗口。
- **HTTP 只用于开发**：密码/session 明文；#28 必须把 TLS 作为上线门禁，不能默认生产 HTTP。
- **配额是硬前置**：10.10.4.71 ext4 未开 project quota；v2 只能展示/告警，硬配额要改挂载/重启或换 xfs。
- **容量**：10–20 并发可行；50 并发需 21–22 GiB，当前只有 15.7 GiB 可用；100 idle 不可行。
- **共享机**：同机有 big data/devplatform/MES/daily-report；DSH 要 cgroup 限额/独立机，避免互相打爆。
- **PWA**：rc.5 没有 Service Worker；离线不支持；换 origin 要重装/重登。
- **Windows ACL**：rc.5 在 Windows 上不校验 `.credentials.yaml` ACL；生产用 Linux 0600，secret 不能放进用户共享目录。
- **安全**：10.10.4.71 root 密码 SSH + 无防火墙 + 5432 暴露；上 v2 前至少限制源 IP/换密码。

## 10. 交接入口

- 地图：#22（先读 Notes + Decisions + 最新评论）。
- 原型：`D:\dsh_dev\.prototype-worktrees\multi-user-gateway`，branch `prototype/multi-user-gateway` @ `75b0905`。
- 研究笔记：见 §6；分支都在远端。
- v1 规格：`docs/specs/v1-intranet-server.md`（单用户基线；v2 规格尚未写）。
- 沙箱：`deploy/sandbox/README.md`；插件管理：`plugins/dsh-plugin-admin/README.md`。
- 服务器只读脚本：`.cache/server-survey.sh`、`.cache/server-survey2.sh`（不含密码）。
- 本报告：`docs/handoff/2026-11-30-v2-multi-user.zh.md`。

---

**交接状态**：本会话到此停止推进；没有再开 #23/#36 的实现工作。下一会话从 #23 收口开始即可。
