# 多用户 DSH 的隔离拓扑与部署平台

> 研究票：#25 · map #22「DSH 内网服务器 v2：多用户空间隔离与管理员权限」
> 分支：research/multi-user-isolation · 日期：2026-11-30 · 基线：DSH 0.2.2-rc.5（9c2670d3）＋ v1 内网单用户部署
> 覆盖范围：A 每用户独立容器 / B 每用户独立进程 / C 共享进程多租户改造；隔离强度、资源与冷启动、10–50 并发容量、生命周期与故障域、Docker socket 风险、v1 迁移回滚；单机 Docker / Swarm / K8s 平台比较。**不写实现，不替维护者做产品决策。**

---

## TL;DR

1. **推荐 A：每用户独立 DSH 容器，跑在单台 Linux Docker 主机上；每用户一个独立 authority（子域/hostname），浏览器直持该实例的 DSH cookie；用户容器内绝不挂 Docker socket；由独立 provisioner 以固定模板管理。** B 是条件性备选，只在“禁止 root 等价 Docker API、且接受较弱隔离”时成立；C 在 rc.5 上不成立，必须改核心身份层。
2. DSH rc.5 是**单 owner、单 `$DSH_HOME`、单进程插件树**；没有用户/角色/租户配置。C 不是“开个开关”，而是重写 principal/authorization、会话/工作区/凭证隔离，并且仍要接受单进程插件故障域。
3. 本机实测：单实例 idle **425–435 MiB**；长期运行/有会话/有插件样本 **1.9 GiB**；首启 **18–27 s**，热启 **7–8 s**；5 个并行首启 **116 s**、热启 **50 s**。启动是 CPU/IO 密集，**不能 50 个同时拉起**，必须预热或限流。
4. 容量下限：**10 并发 8 vCPU / 32 GiB / 256 GB SSD；50 并发 16 vCPU / 128 GiB / 512 GB（工作区 2 GiB/人）或 1 TB（5 GiB/人）**。50 个全部按 idle 0.43 GiB 算 32 GiB 也能跑，但任何活跃会话或启动风暴都会打爆，不能按 idle 采购。
5. **Docker socket = 宿主 root**（官方原文：拿到客户端证书/密钥的人可给 daemon 任意指令，等于宿主 root）。A 的 provisioner 必然持有 root 等价能力，必须与 Caddy/用户网络隔离、固定模板、不接受用户可控参数；管理员文件浏览用宿主 workspace 目录只读挂载，不要用 Docker socket。
6. **单台 Docker 足够 10–50 并发**；K8s 只在多节点/HA/已有平台/集中配额审计时上；Swarm 不推荐（官方未明确弃用，但状态澄清请求长期未答，生态势能不在 Swarm）。
7. v1 迁移用**复制卷、保留快照**，不原地改；A 与 v1 的容器边界最接近，B 需用 systemd 复刻只读根/能力/网络限制，C 需要数据模型迁移。
8. 需要 IT/产品拍板的项见 §12：**“会话存 Postgres”的语义、单源路径 vs 每用户子域、共享模型 key 还是每用户 key、工作区配额、HA 要求、管理员能否 exec/读 DSH_HOME、插件 fan-out 是否必须即时**。其中 #29 已给出“对话历史不入 Postgres、优先每用户 authority”的输入；#33 已指出“即时 fan-out 需要控制面持 owner 会话”，这与“管理员不看对话”存在张力（§11.4）。

---

## 1. 结论与推荐

### 1.1 推荐

**A（每用户独立容器）作为 v2 第一版。**

- 每个用户一个 DSH 容器，独立 `$DSH_HOME` 命名卷、独立 workspace bind mount、独立 cgroup、独立网络命名空间；DSH 仍只绑容器自己的 IP:3080，不发布端口；Caddy 是唯一入口。
- 用户容器**不挂** `/var/run/docker.sock`，不挂宿主 home，不挂其他用户的卷。
- 生命周期由独立 provisioner 管理：创建卷/容器/网络别名、启动/停止、镜像升级、删除/归档；provisioner 持有 Docker 控制面，但与 Caddy、用户容器分网、分进程、分凭证。
- 每用户一个独立 authority（如 `<user>.dsh.internal`）：Caddy 以该 hostname 对外，DSH 只绑容器 IP 并通过 `--trusted-host` 接受该 hostname；cookie host-only，浏览器直接持有该实例的 cookie；控制面默认不代持 DSH cookie（#29 的输入）。
- 每用户 profile 独立可写（插件状态在 profile 文件里）；插件集合由镜像/共享 seed 固定，管理员通过独立控制面改 profile；普通用户的插件管理入口由网关拦截 `/api/pluginManager/*`、`/api/admin/plugins/*`，再做网络隔离（#33 的输入）。
- workspace 用宿主目录 bind mount：用户容器只挂自己的子目录；管理员文件浏览容器只读挂载 workspace 父目录，**不挂** `$DSH_HOME`，从挂载层保证“看文件、不看对话”。如果 fan-out 需要控制面写 profile，只单独挂 `profiles/` 子卷，不挂 sessions/credentials。

### 1.2 条件性备选 B

**只有满足以下条件才选 B：**

- IT 明确禁止任何 root 等价的 Docker API/守护进程暴露，连独立 provisioner 也不接受；且
- 接受 B 的较弱隔离：没有网络命名空间、没有只读 rootfs、没有按容器的 capability 裁剪；靠每用户 UID、`0700` home、systemd 硬化（`ProtectSystem`、`PrivateTmp`、`NoNewPrivileges`、`CapabilityBoundingSet`、`RestrictAddressFamilies` 等）补足；且
- 愿意维护 100 个 systemd 用户单元、UID、端口分配、反向代理动态配置和升级脚本。

B 的价值是**彻底没有 Docker socket**；代价是隔离边界从“容器”退到“Unix 用户 + systemd 沙箱”，且与 v1 的部署形态分叉。

### 1.3 排除 C

C（共享 DSH 进程 + 核心多租户改造）在 rc.5 上不满足地图的硬边界：

- 对话：所有 session 在同一个 `$DSH_HOME`，同进程插件可读全部；UI 过滤不是安全边界。
- 工作区：需要应用层路径授权与路径穿越防护；OS 层没有每用户边界。
- 凭证：一份 `.credentials.yaml` 同时含模型 key 与 cookie 签名密钥；任何能读它的用户/插件拿到全部。
- 插件：插件代码在宿主 Node 进程内、工作区沙箱之外执行；一个插件崩溃/未捕获异常会让整个 DSH 进程退出，所有用户一起掉线。
- 身份：`browserPeer` 的 principal 是 owner；`ConnectionConfig` 没有用户/角色字段；没有 logout；撤销要删 owner 凭据并重启。C 必须新增 principal/authorization 层，并改会话、工作区、凭证、插件的作用域，工作量远大于 A/B。

C 的唯一优势是资源密度和“一个进程好升级”；但它把故障域、凭证边界、插件边界全部合并，和“互不可见/管理员不看对话/普通用户不能启停插件”的目标冲突。**不建议在 v2 第一版走 C。**

### 1.4 平台

- **现在：单台 Linux Docker 主机足够**（10–50 并发、100+ 账号、内网、单 Postgres 容器）。单机是单点故障；如果业务接受工作时间内 best-effort、维护窗口升级，这是最省复杂度且与 v1 最接近的方案。
- **K8s：只在触发条件出现时上**（§9.3）。不要为了“将来可能扩容”先付控制面、CNI、存储类、Ingress、PVC 的复杂度。
- **Swarm：不推荐**。官方页面没有 deprecated 声明，但 roadmap 的状态澄清 issue 自 2020 年仍 open；把 v2 押在生态势能不在的平台不合适。

---

## 2. 约束与判定基线

### 2.1 规模与产品约束

- 100+ 账号，并发 10–50；内网 IP；Postgres 容器；v1 资产兼容（票 #25）。
- 管理员创建账号；管理员可浏览/管理用户 workspace 文件，但**不看对话**；仅管理员全局启停插件，普通用户插件操作拒绝；v1 workspace 归首个管理员（map #22）。
- 这些约束决定了：对话与凭证必须和 workspace 文件分开授权；插件开关必须是“全局”的，不能是每用户自由安装。
- **跨票输入（#29）**：DSH 的 token/cookie 默认不落库；优先每用户独立 authority，让浏览器直持 DSH 自己的 cookie。只有“单 origin 反向代理”拓扑才需要 `instance_credentials`（AES-256-GCM，AAD 绑定 instance/authority/kind，密钥放 KMS/secret、不与 DB 同备份）。DSH 对话历史不入 Postgres；`workspaces.root_path` 与 `instances.dsh_home_path` 分离，这是“管理员看文件、不看对话”的存储层边界（[票 #29](https://github.com/Ar1-s/dsh_dev/issues/29)）。
- **跨票输入（#33）**：插件状态在 per-profile 文件，每用户 profile 必须独立可写；普通用户拒绝靠网关拦 `/api/pluginManager/*` 与 `/api/admin/plugins/*` + 网络隔离。即时 fan-out 需要中央控制面为每个用户实例持 owner 会话（sidecar/agent，或捕获 launch token 换 cookie）；这会与控制面访问实例卷、注入 agent、hostname/cookie 隔离一起成为拓扑约束（[票 #33](https://github.com/Ar1-s/dsh_dev/issues/33)）。

### 2.2 DSH rc.5 的运行时事实

- **单 home**：源码注释原文 “The harness keeps all user data under one root.”；`resolveDshHome` 优先级是显式配置 > `$DSH_HOME` > `~/.dsh`；profiles、sessions、storages、attachments、`.credentials.yaml` 全在同一个 home 下，没有 per-user 子目录或 tenant 概念（[home-paths 源码](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/packages/util/home-paths/src/index.ts)）。
- **单 owner**：浏览器连接共享的 `browserPeer` principal 是 owner；`ConnectionConfig` 只有 `recovery`、`trustedHosts`、`cookieMaxAgeDays`、`maxRequestBodyBytes`，没有用户/角色/租户字段；认证 cookie 只证明“已认证的 owner”，不携带用户身份（[connection README](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/packages/client/connection/README.zh.md)、[config catalog](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/docs/config-catalog.zh.md)）。
- **单进程插件树**：DSH 是 Cordis 插件树，“A running dsh is a plugin tree composed at boot from ordered layers.”；“There is no privileged core to patch”；插件在宿主 Node 进程内组合，profile 变更影响使用该 profile 的所有 session（[architecture](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/docs/architecture.md)、[plugin-manager README](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/packages/boot/plugin-manager/README.zh.md)）。
- **插件代码不在工作区沙箱内**：plugin-manager README 原文 “Profile changes persist across sessions, and installed Host code executes in-process outside the workspace sandbox.”；未捕获异常/unhandled rejection 是 fatal，整个 DSH 进程退出（[plugin-manager README](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/packages/boot/plugin-manager/README.zh.md)；本仓库既有笔记 [plugin-headless](https://github.com/Ar1-s/dsh_dev/blob/research/plugin-headless/research/plugin-headless.md) 对 app-boot 失败表有整理）。
- **Web 不是服务器级防护**：`host` 只接受一个具体 IPv4/IPv6 字面量，`0.0.0.0`/`::` 加载时拒绝；绑定非回环会暴露未受保护的 route 与静态资源；webserver 自身不提供服务器级认证或来源策略（[webserver README](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/packages/host/webserver/README.md)）。
- **cookie/凭据**：cookie 签名密钥是 `client-connection/browser-session` grant，持久化在 `$DSH_HOME/.credentials.yaml`；默认 30 天，host-only、`HttpOnly`、`SameSite=Strict`；没有 logout，删除 owner 凭据记录并重启才撤销全部会话（[connection README](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/packages/client/connection/README.zh.md)）。

**含义：** A/B 能原样复用 rc.5 的“单实例单 owner”模型；C 必须先改核心，且改完后仍要处理单进程插件故障域。

### 2.3 v1 的部署边界

v1 是单用户、x86_64 Linux、Docker Compose、Caddy 唯一入口；DSH 容器只绑容器 IP:3080、不发布端口；根只读、`tmpfs /tmp` exec、`cap_drop ALL` 后只加 CHOWN/DAC_OVERRIDE/FOWNER/SETGID/SETUID、`no-new-privileges`、不挂 Docker socket、不挂宿主 home；卷只有 `dsh-home` 与 `dsh-workspace=/data/workspaces/main`（[v1 规格](../docs/specs/v1-intranet-server.md)、[sandbox README](../deploy/sandbox/README.md)）。v1 明确把“单用户 + 内网 + 最小挂载”作为安全边界，不承诺对抗拿到容器/宿主权限的人。

**含义：** A 是 v1 容器边界的直接延伸；B 要在没有容器的情况下复刻这些限制，必须逐项用 systemd 补；C 把这些边界全部收进一个进程。

---

## 3. 三种拓扑

| | A 每用户容器 | B 每用户进程 | C 共享进程 |
|---|---|---|---|
| 运行单元 | 一个容器/用户 | 一个 systemd unit/用户 | 一个 DSH 进程 |
| `$DSH_HOME` | 每用户命名卷 | 每用户 `/home/<u>/.dsh` | 所有人同一个 home |
| workspace | 每用户 bind mount | 每用户目录 | 应用层路径映射 |
| 网络 | 独立 netns，容器 IP:3080 | 127.0.0.1:<port> | 同一监听端口 |
| 身份/authority | 每容器一个 authority（子域/hostname）；DSH 仍是单 owner | 每进程一个 authority；同一 hostname 下 cookie 不按端口隔离 | 单 authority；必须新增 principal/租户 |
| 插件 | 每容器一份 profile；镜像固定 | 每进程一份 profile；共享 seed | 全进程一份 profile |
| 资源限制 | Docker cgroup | systemd cgroup | 只能应用层，难隔离 |
| 控制面 | Docker daemon + provisioner | systemd + 账号/端口管理 | 应用服务 |

A 的“每用户一份 home/卷/网络命名空间”正好把 DSH 现有的单实例假设包起来；B 用 Unix 用户/进程包；C 把假设拆掉。

---

## 4. 隔离强度

### 4.1 逐项对比

| 边界 | A 容器 | B 进程 | C 共享进程 |
|---|---|---|---|
| 对话 | 强：每用户独立 home/session 文件；其他容器不挂载 | 强：每用户 home，`0700`；同 UID 才可读 | 弱：同 home；插件/进程可读全部；UI 过滤不是边界 |
| 工作区 | 强：每容器只挂自己的目录；管理员另挂父目录只读 | 中强：每用户目录 + 权限/ACL；管理员需 ACL | 弱：应用层授权 + 路径规范化；一处穿越即全泄露 |
| 凭证 | 中强：每 home 一份 `.credentials.yaml`；用户可读自己的 | 中强：同上，靠 UID/权限 | 弱：一份凭证全员可用；cookie 签名密钥也共享 |
| 插件 | 强：每容器一份；插件只能读本容器 home | 中强：每进程一份；插件以该用户身份跑 | 弱：插件在共享进程内，能读所有用户；崩溃全挂 |
| 网络 | 强：独立 netns；用户容器之间不通 | 弱：共享宿主 netns；本机用户可连其他 127.0.0.1 端口 | 弱：同一监听端口 |
| cookie/authority | 强：每用户子域 host-only cookie；可做到控制面不持 cookie | 中：可用子域隔离 cookie，但同 host 的不同端口不隔离 cookie | 弱：单 origin，需网关代持/注入 cookie |
| 进程/内核 | 中：独立 PID/mount/cgroup；仍共享宿主内核 | 中：独立进程；仍共享宿主内核/网络 | 弱：同一进程；一个未捕获异常全挂 |
| 资源 | 强：`--memory/--cpus/pids`；OOM 只杀容器 | 中强：systemd `MemoryMax/CPUQuota/TasksMax` | 弱：应用层限流；一个用户可拖垮全部 |
| 管理员边界 | 强：文件浏览只挂 workspace，不挂 home | 中：靠 ACL；容易误配 | 弱：只能靠应用授权，难证明 |

### 4.2 关键判断

- **容器不是 VM。** 容器共享宿主内核；K8s 文档也明确 “Containers utilize OS-level virtualization and hence offer a weaker isolation boundary than virtual machines”（[K8s multi-tenancy](https://kubernetes.io/docs/concepts/security/multi-tenancy/)）。如果用户能运行任意代码（DSH 的 bash 工具就是），A 仍不足以对抗内核提权；需要 gVisor/Kata 或独立主机。对内网可信员工，A 的边界通常够；对“互相不信任 + 不可信代码”，要再加沙箱运行时。
- **网络命名空间是 A 相对 B 的实质优势。** B 共享宿主网络；即使用 127.0.0.1 绑定，本机其他用户仍可连接其他端口；靠 iptables owner match/防火墙会增加复杂度和误配风险。A 的容器网络默认互不相通，只让 Caddy 进。
- **凭证是 A/B 的共同软肋。** 用户能在自己的 DSH 里跑 shell，就能读自己的 `.credentials.yaml`。如果所有用户共享同一个模型 key，A/B 只是把“一个 key 泄露给 100 人”变成“每个用户都能泄露同一个 key”。**共享 key 必须放到服务端代理，不能放进用户 home；否则只能用每用户 key。** 这是 §12 的 needs-info。
- **C 的“应用层隔离”不是 OS 边界。** 同进程插件可以读 `$DSH_HOME`、读所有 session、拿 cookie 签名密钥；即使 UI/RPC 做了租户过滤，插件代码仍在边界内。要 C 成立，必须把插件也放进每用户沙箱/进程，那已经不是“共享进程”了。
- **即时插件 fan-out 与“管理员不看对话”有结构性张力。** #33 的即时 fan-out 需要控制面持有 owner 会话；owner cookie 能调用对话/文件 API，不只是插件 API。因此“管理员不看对话”在即时 fan-out 下是政策+审计边界，不是技术边界。若必须保持技术边界，选“下次启动/文件同步”fan-out，控制面只挂 `profiles/` 子卷、不持 cookie；或者把 fan-out agent 放进实例内并接受它同样拥有 owner 权限。这个选择应显式记录，不能默认。

---

## 5. 实测：内存、启动、磁盘

### 5.1 环境

- Windows 主机 16 GB；Docker Desktop 28.3.3，Linux VM：**8 vCPU、7.65 GiB 内存、overlayfs**。
- 镜像 `dsh-sandbox:0.2.2-rc.5`（2.37 GB，DSH 0.2.2-rc.5，node:24-bookworm-slim）；容器根只读、5 个 capability、`no-new-privileges`、uid/gid 1000、独立新卷。
- 生产 live 样本 `dsh-sandbox-dsh` 运行约 2 小时，有 2 个 session、插件和 18 MB 附件；它不是 idle 基线，只作为“运行一段时间后的上限样本”。

### 5.2 数据

| 指标 | 单实例 | 5 个并行 |
|---|---|---|
| 首启（新卷） | 27.1 s（base）；18.5 s（laser） | **115.9 s** wall |
| 热启（同卷） | 7.4 s | **50.0 s** wall |
| idle 内存 | 430–435 MiB | 422.9/436.1/435/433.8/430.4 MiB；合计 **2158.2 MiB** |
| PIDs | 12 | 12/容器 |
| idle CPU | 0.2–1.9% | 0.31–1.87% |
| 可写层 | 12.3 kB | 12.3 kB/容器 |
| 新 `DSH_HOME` | 208 K（base）/532 K（laser） | 208 K/容器 |

补充：

- 5 个并行热启在 `dsh web:` 行出现后仍有明显工作：启动 15 s 时 scale-4 CPU **246.41%**、scale-5 **279.3 MiB / 129.66%**；再等 45 s 才稳定到 422.7–429.2 MiB、0.22–0.29% CPU、12 PIDs。**“日志出现 web 行”不等于可服务。**
- live 样本 `docker stats` = **1.937 GiB / 7.65 GiB，CPU 1.02%，12 PIDs**；`docker top` 里 node 进程 RSS **1,275,796 KB（约 1.27 GB）**。`$DSH_HOME` 64 M：`test/` 29 M、`attachments/` 18 M、`profiles/` 680 K、`sessions/` 400 K、`storages/` 32 K、`cache/` 504 K。扣掉测试数据后典型 home 约 35 M，主要来自附件；长期使用会继续长。
- 镜像 2.37 GB 是共享层；`docker ps -s` 的 “virtual 1.88 GB” 不是每容器磁盘占用，每容器可写层只有 12.3 kB。**磁盘大头是共享镜像 + 每用户 workspace + home 里的附件/会话，不是容器层。**
- 本机 live 容器只挂了 `dsh-home` 卷，没有 workspace 挂载；v1 生产另有 `dsh-workspace`。所以本机没有可信的 workspace 体积数据，§6 的磁盘账把 workspace 作为变量。

### 5.3 口径与限制

- 这是 Docker Desktop 的 Linux VM，不是生产 Linux 主机；冷启动可能偏慢，内存读数在容器内仍可比。**把 27 s/116 s 当保守上限，不要当生产精确 SLA。**
- “idle” 是启动后 15 s 的读数；实际可服务要等 CPU 稳定，建议按 45–60 s 的稳定态看。
- 生产 live 的 1.9 GiB 含 2 个 session 和插件，不能当每个用户的常态；但说明 430 MiB 不是永远不变的上限。
- 没有测 B 的 Node 进程启动/内存；B 的原型应由票 #36 补测。A/B 的 DSH 进程本身工作量相近，差异主要在容器启动、镜像层和网络命名空间。

---

## 6. 容量账与下限

### 6.1 假设

- 生产 Linux x86_64、SSD、Docker Engine；不是 Docker Desktop。
- 每容器内存上限 **2 GiB**；规划用 **1.5 GiB/活跃用户** 的平均值（live 1.9 GiB 是峰值样本，不是平均）；idle 0.43 GiB。
- 宿主固定开销 8 GiB（OS、Docker、Caddy、Postgres、监控/日志）。
- 20% 余量；100 个账号；并发 10/25/50。
- workspace 配额未知，按 2 GiB/人做基线，另给 5 GiB/人的磁盘档。

### 6.2 内存与 CPU

规划公式（并发 N）：

```text
RAM ≈ 8 GiB + N × 1.5 GiB × 1.2
CPU ≈ 8 vCPU（N≤25）；16 vCPU（N=50，主要给启动风暴和 agent 工具峰值）
```

| 并发 | 规划 RAM | 建议 CPU | 说明 |
|---|---|---|---|
| 10 | 32 GiB | 8 vCPU | 10×1.5×1.2+8≈26，向上取 32 |
| 25 | 64 GiB | 8–12 vCPU | 25×1.5×1.2+8≈53，向上取 64 |
| 50 | **128 GiB** | **16 vCPU** | 50×1.5×1.2+8≈98，向上取 128；按 2 GiB 硬限则 50×2+8=108，仍应留余量 |

- **32 GiB 跑 50 个 idle 容器**（50×0.43+8≈29.5）数学上成立，但没有活跃余量；只要几个 session 长到 1–2 GiB 或发生启动风暴就会 OOM。**不要按 idle 采购。**
- 100 个账号全部常驻：idle 基线 100×0.43≈43 GiB；若其中 50 个活跃按 1.5 GiB 计约 75 GiB，加 8 GiB 与余量约 128 GiB，偏紧；若按 2 GiB 峰值则需 160–192 GiB。**不推荐“100 个全部常驻 + 50 个峰值”还压在 128 GiB。**
- CPU 稳态很低（每容器 0.2–1.9%），但启动时单容器可到 130–280%；agent 跑构建/测试也会突发。CPU 限制是上限不是预留；50 个 `--cpus=2` 是 100 vCPU 的 ceiling，不代表要买 100 核。

### 6.3 启动风暴

| 场景 | 实测/推算 | 结论 |
|---|---|---|
| 单实例首启 | 18–27 s | 每个用户第一次登录要等 |
| 单实例热启 | 7–8 s | 之后可接受 |
| 5 并行首启 | 115.9 s wall | 约 4.3× 单启 |
| 5 并行热启 | 50.0 s wall | 约 6.8× 单启 |
| 50 个按 5 并发首启 | 10 批 × 116 s ≈ **19 分钟** | 不能接受 |
| 50 个按 5 并发热启 | 10 批 × 50 s ≈ **8.3 分钟** | 登录风暴仍不可接受 |
| 50 个按 3 并发热启 | 17 批 × 约 35–50 s ≈ **10–14 分钟** | 必须预热/排队 |

**建议：** 上班前预热（或工作时间保持容器运行），新启动限 2–4 并发；前端显示 “starting” 并排队；夜间/空闲 30–60 分钟停止以省内存。若 128 GiB 主机能承受，**工作时段让 100 个容器常驻**是消除冷启动最直接的办法（idle 43 GiB），但要接受 50 个活跃时的内存峰值，且要有 OOM/驱逐策略。

### 6.4 磁盘

```text
Disk ≈ 20 GB（OS/镜像/日志/Postgres） + 100 × (home 0.5 GB + workspace W GB) × 1.2
```

- W=2 GiB：20 + 100×2.5×1.2 = **320 GB** → 512 GB SSD。
- W=5 GiB：20 + 100×5.5×1.2 = **680 GB** → 1 TB SSD。
- 镜像 2.37 GB 只存一份；容器可写层可忽略；主要增长是 workspace、附件、session 日志、Office 输出、备份。
- 需要 per-user workspace 配额（如 2/5 GiB）和清理策略；否则 100 个用户的无限制 workspace 会把磁盘吃满，而磁盘满是单机 A 的全员故障。

### 6.5 容量下限结论

| 目标 | CPU | RAM | 磁盘 | 备注 |
|---|---|---|---|---|
| 10 并发、100 账号 | **8 vCPU** | **32 GiB** | **256 GB SSD** | 不建议再低；16 GiB 只能跑很轻的 idle |
| 25 并发 | 8–12 vCPU | 64 GiB | 512 GB SSD | 启动并发限 3–4 |
| 50 并发 | **16 vCPU** | **128 GiB** | **512 GB–1 TB SSD** | 2 GiB/容器；工作区 2 vs 5 GiB |
| 100 全部常驻 + 50 峰值 | 16–24 vCPU | 160–192 GiB | 1 TB SSD | 不推荐作为默认，除非明确要零冷启动 |

这些是“能运行且留余量”的下限，不是性能 SLA；如果要求 50 个同时首启在 2 分钟内完成，单机 16 vCPU 也不够，需要预热或更多主机。

---

## 7. 生命周期、升级、排障、故障域

| 维度 | A 容器 | B 进程 | C 共享进程 |
|---|---|---|---|
| 创建 | 建卷 + 建容器 + 网络别名；镜像固定 | `useradd` + home + systemd unit + 端口 | 插入 DB 行 |
| 启动/停止 | `docker start/stop`；秒级 | `systemctl start/stop`；秒级 | 无实例概念 |
| 升级 | 构建新镜像，滚动重建；home 保留 | 替换共享运行时，重启所有 unit | 重启一个进程 |
| 回滚 | 切回旧镜像 tag，重建容器 | 切回旧运行时，重启 | 切回旧版本，全体重启 |
| 排障 | `docker logs/exec/stats/top`；按用户隔离 | `journalctl -u`、`ps`；共享宿主日志 | 一份日志，跨用户噪声 |
| 删除/归档 | 停容器、保留/归档卷 | 停 unit、归档 home | 删 DB 行 + 数据清理 |
| 100+ 实例/卷/凭据 | 卷/目录命名、配额、备份、归档要自动化；authority 证书/子域逐实例 | UID/端口/unit/子域逐用户；无卷但有 home 备份 | 一个库/一套凭证；但租户边界靠应用 |
| 配额 | cgroup `--memory/--cpus/pids` | systemd `MemoryMax/CPUQuota/TasksMax` | 应用层，难硬限 |
| 故障域 | 单容器崩溃隔离；Docker/宿主崩溃全员 | 单进程崩溃隔离；共享运行时升级全员 | 单插件/未捕获异常全员；一个用户拖垮全部 |
| 复杂度 | 中：provisioner + 镜像 + 网络 | 中高：UID/端口/防火墙/systemd | 高：核心身份/授权/数据模型改造 |

**升级细节（A/B 共同）：** v1 沙箱 entrypoint 会按 `.seed-id` 刷新卷里的 `profiles/web`，保留 `cordis.patch.yml`，最多留 3 个 bak；升级后必须用 `dsh --dump-config` 断言插件集合（[sandbox README](../deploy/sandbox/README.md)、entrypoint）。插件不兼容可能被静默跳过（`skippedBundles`），所以“升级成功”不等于“插件都在”；要有断言/告警。

**A 的创建/停止是“多一步”的，但每一步都可脚本化、可审计；B 没有镜像，但 UID/端口/防火墙/代理配置是长期手工面。** C 的创建最简单，代价是隔离。

---

## 8. Docker socket 与权限边界

### 8.1 为什么是 root

Docker 官方安全页明确：

- “only trusted users should be allowed to control your Docker daemon”；
- Docker 允许把宿主 `/` 挂进容器且不限制容器访问权限；容器可无限制改宿主文件系统；
- 若用 Web server 调 Docker API 创建容器，必须严格校验参数，防止恶意参数创建任意容器；API 暴露给容器等于提权；必须 HTTPS + 证书，且只可信网络/VPN（[Docker Engine security](https://docs.docker.com/engine/security/)）。
- 拿到 Docker 客户端证书/密钥的人可以给 daemon 任意指令，**giving them root access to the machine hosting the daemon**；“Guard these keys as you would a root password!”（[protect access](https://docs.docker.com/engine/security/protect-access/)）。

**结论：任何用户容器只要挂到 `/var/run/docker.sock`，用户在 DSH 的 bash 里就能 `docker run -v /:/host ...` 拿到宿主 root。只读挂载也不行：只读 API 能泄露容器/镜像/环境信息，且 socket 的协议不是一个可安全过滤的普通文件。A 的用户容器绝不挂 socket；B/C 也不该挂。**

### 8.2 A 的 provisioner 怎么放

A 必须有东西创建/启动/停止容器。这个组件持有 Docker 控制面，**本身就是 root 等价**；不能把它藏进 Caddy 或用户容器里当成“普通服务”。

最低要求：

- 独立进程/独立主机用户/独立网络，不与 Caddy、用户容器共享凭证；只通过 Unix socket 控制本机 Docker，不开 TCP。
- **固定模板**：镜像、入口、卷、网络、capability、只读根、资源限制都由服务端模板决定；用户只能传“用户 ID”，不能传镜像名、挂载路径、命令、环境变量、端口。
- 用户 ID 做白名单/映射校验；卷路径由 ID 派生并 `realpath` 校验，防路径穿越；禁止 `docker exec` 从 Web 调用。
- 审计每次 create/start/stop/delete；限流；失败告警。
- 如果非要跨主机/TCP，必须 mTLS + 只信内网/VPN；即使如此，仍按 root 等价保护密钥。

**替代方案：**

1. **systemd 模板 unit**：provisioner 只写受控的 unit 文件，unit 里调用固定的 `docker run` 参数；用户容器仍不挂 socket。它把“任意 Docker API”收窄成“固定模板”，但写 unit 仍是 root 等价，需要同样的审计。
2. **rootless Docker / Podman**：rootless 让 daemon 与容器都在 user namespace 内、无需 root；依赖 `newuidmap/newgidmap`、`/etc/subuid`、`/etc/subgid` 至少 65,536 个从属 UID/GID，systemd user service + `loginctl enable-linger`（[Docker rootless](https://docs.docker.com/engine/security/rootless/)）。Podman 是 daemonless，“Most Podman commands can be run as a regular user”；非 root 用户的容器对其他用户不可见；rootless 网络需 `pasta`，老内核需 `fuse-overlayfs`，NFS 等分布式文件系统不支持（[Podman docs](https://docs.podman.io/en/latest/markdown/podman.1.html)）。**这是后续硬化方向，不是 v2 第一版的最简路径**：100 个用户的服务、端口、网络、升级会更复杂。
3. **API allowlist/只读代理**：只能降低误用面，不能把 root 等价变成非 root；不要把它当安全边界。

### 8.3 管理员文件浏览

不要用 Docker socket 做“管理员浏览用户文件”。用宿主目录：

- workspace 放 `/srv/dsh/workspaces/<user>`；用户容器只 bind mount 自己的子目录；管理员文件浏览容器只读挂载 `/srv/dsh/workspaces`（需要管理时再单独 RW + 审计）。
- `$DSH_HOME` 放 `/srv/dsh/homes/<user>` 或命名卷，**不挂给管理员文件浏览容器**；这样从挂载层保证“看 workspace、不看对话/凭证”。如果插件 fan-out 需要控制面改 profile，把 `profiles/` 拆成独立子卷单独挂给控制面，sessions/attachments/.credentials.yaml 仍留在不暴露的 home 卷里。
- 用户容器里不要出现其他用户的路径；不要共享同一个 workspace 父目录给用户容器。
- 这套做法不需要管理员容器持有 Docker socket，也不需要跨 100 个命名卷做 `docker cp`。

---

## 9. 平台比较：单机 Docker / Swarm / K8s

### 9.1 对比

| 维度 | 单台 Docker | Swarm | K8s |
|---|---|---|---|
| 与 v1 的距离 | 最近：同一镜像/卷/Caddy/网络 | 中：service/overlay/secret 要改 | 远：Pod/PVC/Service/Ingress/CNI |
| 动态 100 用户 | 自己写 provisioner；Docker API | service 可声明，但 100 个 service/volume 仍要管理 | Deployment/StatefulSet + PVC + 调度；最成熟 |
| 隔离 | 容器 netns/cgroup/只读根（按 v1 模板） | 容器 + overlay 网络；仍共享宿主内核 | namespace/RBAC/Quota/NetworkPolicy/PSA；仍共享内核 |
| 资源配额 | Docker `--memory/--cpus` | service resource limits | ResourceQuota/LimitRange + Pod limits |
| 网络策略 | Docker 网络 + Caddy | overlay + 有限策略 | NetworkPolicy（需 CNI） |
| 升级/回滚 | 自己滚动；镜像 tag | 内置滚动更新/回滚 | 内置 rollout/rollback |
| HA/多节点 | 无；单点 | 有，但运维面小 | 有，生态完整 |
| 运维复杂度 | 低（单机） | 中（但状态/生态存疑） | 高（控制面/CNI/存储/Ingress） |
| 适用 | 当前 10–50 并发、单机、best-effort | 已有 Swarm 且小规模 | 多节点/HA/已有平台/集中治理 |

### 9.2 Swarm 的状态要写准

官方页仍称 “Swarm mode is an advanced feature for managing a cluster of Docker daemons.”，并说 “Use Swarm mode if you intend to use Swarm as a production runtime environment.”；页面**没有** deprecated/maintenance 声明（[Swarm](https://docs.docker.com/engine/swarm/)）。但 Docker roadmap 的 “Support Swarm mode / clarify its status” issue 自 2020-11 仍 open，正文说 SwarmKit 仍在上游开发、生态已向 K8s 倾斜，作者无法向老板证明它是受支持方案（[roadmap #175](https://github.com/docker/roadmap/issues/175)）。

**结论：不能说“官方已宣布维护模式”；只能说“官方未明确弃用，但状态澄清请求长期未答、生态势能不在 Swarm”。** 对 v2 这种 100+ 用户、要长期升级的內网系统，不选 Swarm。

### 9.3 K8s 什么时候必须上

K8s 的多租户不是“一个 namespace 就安全”：

- “Kubernetes does not have first-class concepts of end users or tenants”；namespace 隔离 “well-supported... has a negligible resource cost. However, it can be difficult to configure, and doesn't apply to Kubernetes resources that can't be namespaced, such as Custom Resource Definitions, Storage Classes, and Webhooks.”；hard multi-tenancy 是光谱，不是单一开关（[K8s multi-tenancy](https://kubernetes.io/docs/concepts/security/multi-tenancy/)）。
- ResourceQuota 限制 namespace 聚合 CPU/内存/Pod/PVC/存储；超限 API 返回 `403`；“Neither contention nor changes to quota will affect already created resources.”；配额独立于集群容量（[ResourceQuota](https://kubernetes.io/docs/concepts/policy/resource-quotas/)）。
- NetworkPolicy 默认 pod 非隔离；一旦选中并声明方向才隔离，规则 additive；需要支持 NetworkPolicy 的 CNI；只到 L3/L4，不能做 TLS，不能阻止 loopback/节点来源（[NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/)）。
- Pod Security Standards 三档；Restricted 要求 non-root、禁提权、seccomp RuntimeDefault、drop ALL caps、禁 hostNetwork/hostPID/hostIPC/hostPath、hostPort 仅 0/未设（[PSA](https://kubernetes.io/docs/concepts/security/pod-security-standards/)）。
- 容器共享内核，弱于 VM；不可信代码要 gVisor/Kata 或独立节点（[K8s multi-tenancy](https://kubernetes.io/docs/concepts/security/multi-tenancy/)）。

**触发上 K8s 的条件（满足任一）：**

1. 需要 HA/零停机/多主机故障切换；
2. 单机超过约 50–100 并发或 128–256 GiB，需要调度/装箱/扩容；
3. 团队已经有 K8s 平台、监控、Ingress、存储类，复用比自建便宜；
4. 需要集中 RBAC/ResourceQuota/NetworkPolicy/审计，或合规要求节点隔离；
5. 需要按用户自动扩缩、批量滚动升级、故障自愈；
6. 未来要把 DSH 与其他服务混布，需要统一调度。

**不满足就别上。** 单机 Docker 的故障域是“宿主挂了全员挂”，K8s 也仍有控制面/CNI/存储故障域；K8s 不会自动让容器变成 VM 级隔离。

---

## 10. v1 迁移与回滚

### 10.1 A 的迁移

1. **快照/复制** v1 的 `dsh-home` 与 `dsh-workspace` 卷；停止 v1 栈（避免两个 DSH 同时写同一卷）。
2. 首个管理员容器挂载 **复制后的** home 与 workspace（workspace 尽量保持 `/data/workspaces/main` 路径，避免 v1 session 的 cwd 失效）；启动后验证 sessions、attachments、plugins（`dsh --dump-config`）。
3. 其他用户使用空 home/workspace；账号在 Postgres 创建；首次登录时 provisioner 建容器。
4. v1 原卷保持不动，作为回滚快照；v1 compose 保留。
5. 验证清单：旧 session 可打开、附件可读、workspace 文件在、插件集合与 v1 一致、cookie 重新登录、Caddy 路由正确。

### 10.2 B 的迁移

- 把 v1 home 复制到 `/home/<admin>/.dsh`，workspace 复制到 per-user 目录；systemd unit 指向该 home。
- 用 systemd 复刻 v1 的只读根/`PrivateTmp`/`NoNewPrivileges`/`CapabilityBoundingSet`/`RestrictAddressFamilies`；不能只靠“普通用户”就当等价。
- 端口分配、Caddy upstream、防火墙要一起迁移；v1 的容器网络假设不再成立。

### 10.3 C 的迁移

- 需要把 v1 的 session/attachment/storage/workspace 导入新的多租户存储；如果“会话存 Postgres”指对话历史，还要写持久化适配器；这是票 #29/#34 的范围，不是本票能定的。
- 回滚要同时回滚 DB schema 与文件导入；复杂度最高。

### 10.4 回滚

- 停 v2 → 恢复 v1 卷快照 → 启动 v1 compose；保留旧镜像 tag。
- v1 只有单用户，回滚后其他用户在 v2 期间产生的数据不会自动回到 v1；要么归档导出，要么明确“回滚只恢复管理员/v1 数据”。
- Postgres 新库单独备份；v1 没有 DB 的话，回滚不依赖它；不要让 v2 的 schema 迁移不可逆地改 v1 资产。
- **A 的回滚最干净**：v1 卷是复制品，v2 失败不影响原卷；B 需要恢复 home/unit；C 需要 DB + 文件双回滚。

---

## 11. 跨切面：凭证、插件、管理员边界

### 11.1 模型 key 不能共享进用户 home

- 每个 DSH 的 `.credentials.yaml` 里可能有模型 API key 和 cookie 签名密钥；用户在自己的容器里能读自己的文件（这是 DSH 的 owner 模型，不是漏洞）。
- 如果 100 个用户共用同一个模型 key，任何一个用户泄露它就等于全员泄露；A/B 的“每用户 home”只隔离了文件，不解决共享 secret 的扩散。
- 选项：**每用户 key**（用户自带/管理员分发，泄露影响单用户）或 **服务端 LLM 代理**（DSH 只拿短期 token，真实 key 不进用户容器）。共享 key 直接放进每个 home 不可接受。
- C 更差：一份凭证在共享进程里，任何插件/用户路径都可能读到。

### 11.2 插件全局开关与 fan-out

- #33 的输入：插件状态在 per-profile 文件，每用户 profile 必须独立可写；普通用户拒绝靠网关拦 `/api/pluginManager/*` 与 `/api/admin/plugins/*` + 网络隔离。A 的每用户 home 正好给每个实例一份可写 profile；B 同；C 只有一份，无法做到“每用户独立可写”而不改核心。
- A 的全局启停：管理员控制面改每个实例的 profile（或共享 seed），重启/重载实例；镜像固定插件集合，普通用户镜像可隐藏管理入口作为纵深，但**主边界是网关拦截 + 网络隔离**（#33）。
- 即时 fan-out 需要控制面持 owner 会话/注入 agent（#33）；见 §4.2 的张力：owner cookie 不只能改插件，也能读对话。若“管理员不看对话”要求技术边界，选下次启动 fan-out；若必须即时，需把“控制面可代持 owner”写成显式风险，并加审计/最小权限 agent。
- 控制面访问/注入能力：A 的 provisioner 本来就能访问宿主卷，但应只把 `profiles/` 子卷挂给 fan-out 组件；sidecar/agent 可做成独立容器，仅挂 profile 子卷 + 能访问实例的管理端口，不挂 sessions/.credentials，也不与用户容器共享 netns。B 可以直接读写 home/注入 unit，但没有容器边界，agent 会以该用户或 root 身份运行，隔离更弱。C 不需要注入，因为控制面就是同进程——这也正是它没有边界的原因。
- B：共享 profile seed + 所有 unit 重启；要防止用户本地改 profile 造成漂移；即时 fan-out 同样需要 owner 会话，且同 host 的 cookie 不按端口隔离，需子域。
- C：一个 profile 改完全体生效，但插件崩溃/未捕获异常也全体生效；且用户可能通过插件管理入口越权。
- 升级要断言 `--dump-config`，并检查 `skippedBundles`；不兼容插件会被静默跳过，不能只看“容器起来了”。

### 11.3 管理员“看文件不看对话”

- A 的挂载方案（§8.3）是最强、最便宜的：管理员容器只挂 `/srv/dsh/workspaces`，不挂 `/srv/dsh/homes`；对话/凭证在 home 卷里，物理上不可见。
- B 用 ACL/组权限，管理员需要 traverse 每个用户目录；一次 `chmod -R` 或 ACL 误配就可能越界，审计更难。
- C 只能靠应用层授权；要证明“管理员不能看对话”需要审计每一条文件/会话读取路径，成本最高。
- 如果管理员需要“管理文件”而不是只读，给管理员容器单独 RW 挂载 + 操作审计；不要给普通用户容器父目录。

### 11.4 authority/cookie 与 100+ 实例运维边界

- #29 的输入：优先每用户独立 authority，浏览器直持 DSH cookie；只有单 origin 反代才需要 `instance_credentials`。A 天然支持每容器一个 hostname/子域；B 也能做子域，但同一 hostname 下 cookie 不按端口隔离，必须用子域或网关注入；C 是单 authority，必须核心改造。
- 如果选单 origin + 路径：Caddy 需要为每个用户保存/注入 DSH cookie，落到 `instance_credentials`（AES-256-GCM，AAD 绑定 instance/authority/kind，密钥 KMS/secret，不与 DB 同备份）。这会让控制面成为“能代持用户会话”的高价值目标；能避免就避免。
- 100+ 用户下，A 的运维对象是 100+ 容器、100+ home 卷、100+ workspace 目录、100+ authority/证书/路由；B 是 100+ UID/unit/端口/子域；C 是 1 套服务 + 应用层租户。A 的对象多，但每个对象边界清晰、可脚本化；C 的对象少，但边界靠代码正确性。
- 备份/归档：A 按卷/目录备份，workspace 与 home 分开（home 含对话/凭证，备份访问要更严）；B 按 home；C 按 DB + 文件。**不要把 home 备份和 workspace 备份给同一组管理员权限**，否则“不看对话”在备份层失效。

---

## 12. 未决项与 needs-info

以下不是研究能替维护者/IT 决定的；未确认前，上面的推荐带假设。

| # | 问题 | 为什么影响结论 | 谁能答 | 未答时的暂定假设 |
|---|---|---|---|---|
| 1 | 生产主机规格/OS/磁盘/是否允许 rootful Docker 或 rootless | 决定容量下限、A 是否可行、是否必须 B | IT | Linux x86_64、128 GiB、SSD、rootful Docker |
| 2 | 每用户 workspace 配额、保留期、备份 RPO/RTO | 决定磁盘 512 GB 还是 1 TB、是否需要备份系统 | 产品/IT | 2 GiB/人、90 天、每日备份 |
| 3 | “会话存 Postgres”指登录会话还是 DSH 对话历史 | 若对话历史必须进 Postgres，A/B 需要持久化适配器；影响 #29/#34 | 产品/架构 | 登录会话/账号在 Postgres；对话仍在 DSH_HOME 文件 |
| 4 | 模型 key 是共享还是每用户 | 共享 key 放进用户 home 不可接受；决定是否要 LLM 代理 | 产品/安全 | 每用户 key 或服务端代理；绝不共享进 home |
| 5 | 是否要求 HA/零停机；维护窗口 | 决定单机 Docker 还是 K8s/多主机 | IT/产品 | 工作时间内 best-effort，允许维护窗口 |
| 6 | 管理员能否 `docker exec`/读用户 `$DSH_HOME` | 若可以，“不看对话”只是政策而非边界；影响审计设计 | 产品/安全 | 不可以；只通过 workspace 文件浏览，操作审计 |
| 7 | 插件清单、升级节奏、是否允许用户安装 | 决定镜像固定/共享 seed/C 的可行性 | 产品 | 管理员固定清单，用户不可安装 |
| 8 | 入口是单域名 + 路径还是每用户子域名；TLS/PWA | 影响 Caddy/网关路由、cookie 作用域、证书 | #30/#32 | 单域名 + 路径或通配子域名，Caddy TLS |
| 9 | 上班高峰并发/登录风暴、空闲停止策略 | 决定预热数量和启动队列 | 运维 | 50 个在 9:00 左右集中登录；预热/限流 |
| 10 | 插件 fan-out 是否必须即时；是否接受控制面代持 owner 会话 | 即时 fan-out 与“管理员不看对话”冲突；决定 fan-out 机制和审计 | 产品/安全/#33 | 优先下次启动/文件同步；控制面不持 owner cookie |
| 11 | 入口是单 origin + 路径还是每用户子域 | 决定是否需要 `instance_credentials`、cookie 注入、控制面代持会话 | #29/#30/#32 | 每用户子域，浏览器直持 DSH cookie |

**未决项（研究侧）：**

- #29/#33 的输入已经把“单 origin vs 每用户 authority”“即时 fan-out vs 下次启动”变成显式架构选择；本票不替维护者选，但 A 对两者都留了实现空间，C 对两者都需要核心改造。
- B 的 Node 进程启动/内存没有实测；如果 B 进入候选，票 #36 应补测（同机 10/50 进程的启动、RSS、CPU）。
- A 的 provisioner 具体形态（systemd 模板 vs Docker API 服务）需要安全评审；本票只给边界，不选实现。
- 若“对话历史必须存 Postgres”，需要 #29/#34 先确认 DSH 的持久化 seam；在确认前不要把 A/B 的“文件在 home”当成最终数据模型。
- 是否需要对不可信代码加 gVisor/Kata；这取决于用户是否被允许运行任意构建/脚本，以及 IT 的威胁模型。

---

## 13. 复现实验

环境：Windows + Docker Desktop 28.3.3；`docker info` = 8 vCPU、8,214,179,840 B（约 7.65 GiB）VM、overlayfs；镜像 `dsh-sandbox:0.2.2-rc.5`。

测量口径：

- 单实例：新卷 `docker run -d --name dsh-mu-probe-dsh --read-only --tmpfs /tmp:exec --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETGID --cap-add SETUID --security-opt no-new-privileges -p 127.0.0.1:38123:3080 -v dsh-mu-probe-home:/data/dsh-home dsh-sandbox:0.2.2-rc.5`；用日志时间戳算首启，`docker restart` 算热启；`docker stats --no-stream` 读 idle；`docker top` 看进程 RSS。
- 5 并行：同命令换容器名/卷/端口 38131–38135，记录 wall time；启动后 20 s 读一次，等 45 s 再读稳定态。
- 磁盘：`docker ps -s` 看可写层；`docker exec ... du -sh /data/dsh-home`；live 样本看 `du -sh /data/dsh-home/*`。
- 注意：PowerShell 下 `--cap-add A,B` 会被当成一个未知 cap，必须重复 `--cap-add`；`/proc` 循环在 PowerShell 引号里容易被拆坏，用 `docker top` 更稳。

---

## 主要来源

- DSH： [architecture](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/docs/architecture.md)、[connection README](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/packages/client/connection/README.zh.md)、[webserver README](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/packages/host/webserver/README.md)、[plugin-manager README](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/packages/boot/plugin-manager/README.zh.md)、[home-paths 源码](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/packages/util/home-paths/src/index.ts)、[config catalog](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3/docs/config-catalog.zh.md)
- 本仓库： [v1 规格](../docs/specs/v1-intranet-server.md)、[sandbox README](../deploy/sandbox/README.md)、[plugin-headless 笔记](https://github.com/Ar1-s/dsh_dev/blob/research/plugin-headless/research/plugin-headless.md)、[票 #29](https://github.com/Ar1-s/dsh_dev/issues/29)、[票 #33](https://github.com/Ar1-s/dsh_dev/issues/33)
- Docker： [Engine security](https://docs.docker.com/engine/security/)、[protect access](https://docs.docker.com/engine/security/protect-access/)、[rootless](https://docs.docker.com/engine/security/rootless/)、[resource constraints](https://docs.docker.com/engine/containers/resource_constraints/)、[Swarm](https://docs.docker.com/engine/swarm/)、[roadmap #175](https://github.com/docker/roadmap/issues/175)
- Podman： [podman(1)](https://docs.podman.io/en/latest/markdown/podman.1.html)
- Kubernetes： [multi-tenancy](https://kubernetes.io/docs/concepts/security/multi-tenancy/)、[ResourceQuota](https://kubernetes.io/docs/concepts/policy/resource-quotas/)、[NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/)、[Pod Security Standards](https://kubernetes.io/docs/concepts/security/pod-security-standards/)
