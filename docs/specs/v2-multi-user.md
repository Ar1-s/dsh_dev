# DSH 内网服务器 v2：多用户空间隔离与管理员权限 实施规格

> 状态：**v1.0 定稿**（2026-12-08）——§18 三项定稿条件全部满足：决策会 14 问拍板（`docs/reviews/2026-12-07-v2-decision-agenda.zh.md`）；[#61](https://github.com/Ar1-s/dsh_dev/issues/61) 动态活跃定版 10 条 + [#36](https://github.com/Ar1-s/dsh_dev/issues/36) 定版数据已吸收（维护者逐项点头，#36 已关）；并发口径双轨拍板（§13.1）；F3 四问维护者拍板（IT 不配合：内网全放开/长期 HTTP/不加硬件/暂不备份，#35 已关）；维护者复核 §16 十五条风险无异议（2026-12-08，#28 关票）。后续修订走版本号递增 + 对应章节风险表更新；实施拆分见 [#27](https://github.com/Ar1-s/dsh_dev/issues/27)（§15）。
> 地图：[#22](https://github.com/Ar1-s/dsh_dev/issues/22) · 本规格票：[#28](https://github.com/Ar1-s/dsh_dev/issues/28) · 里程碑拆分票：[#27](https://github.com/Ar1-s/dsh_dev/issues/27)
> 评审依据：`docs/reviews/2026-12-07-v2-plan-review.zh.md`（路线评审）· `docs/handoff/2026-11-30-v2-multi-user.zh.md`（研究交接）
> DSH 版本锁定：**0.2.2-rc.5**。v2 全部结论以此版本为准；升级 DSH 必须先重跑 §16 风险清单中标 S 的接缝验证。

---

## 0. 怎么读这份规格

- 要部署：读 §3、§4、§13、§15。
- 要写实现票：读 §5–§12 + §14 验收清单 + §15 实施顺序；每张实施票引用本规格章节号。
- 要验收：读 §14；要评估风险：读 §16；要理解「为什么不是别的做法」：读 §3.1 与各节 D 级标注。

规格里的路径、字段名、状态码、端口号、目录名、cookie 名都是**规范性**的；实现不得静默改名。若实现中发现某条不可行，先改本规格并记录原因，再改代码。

证据等级（沿用 v1 规格约定）：

- **S**：已在研究/原型中直接实测或读源码核对；引用见 §17。
- **D**：本规格的设计取舍（含 2026-12-07 决策会拍板）；实施票可修改，但必须记录原因并回写本规格。
- **U**：未在目标环境验证；必须由 M5 验收或生产校准关掉，不能口头通过（#36 原型已定版关票）。

范围排除的既有事实（防实施票误引）：rc.5 的 file-bridge 只有 spec、**未实现**；rc.5 **无 Service Worker**，PWA 离线能力不在 v2 验收范围（S，#34）。

---

## 1. 目的地与范围

### 1.1 目的地

在同一台内网 Linux Docker 主机上，把 v1 的单用户 DSH 服务升级为多用户平台：

1. 每个用户拥有独立的 DSH 实例（容器）、独立 workspace、独立对话空间；用户之间互相不可见。
2. 平台统一登录（本地账号/密码）；登录后浏览器直连该用户自己的实例端口。
3. 管理员通过独立 `/admin` 管理用户、工作区文件与插件全局策略，但**看不到任何用户的对话**（列表/标题/正文一律不可见）——对话不可视靠拓扑保证，不靠 UI 隐藏。
4. **只有管理员**能全局启停插件（下次启动收敛）；普通用户在自己实例内的插件管理操作被前置代理按路径拒绝。
5. v1 数据一次性迁移给首个管理员，v1 凭据全局失效。

### 1.2 范围基线（继承已关票与决策会）

| 项 | v2 决定 | 来源 |
|---|---|---|
| 隔离拓扑 | A：每用户独立 DSH 容器 + 每用户端口 authority + 浏览器直持该实例 `dsh-auth-*` cookie；平台网关零 DSH secret | #25（S）、#30 原型 15/15（S） |
| 账号规模 | 账号 100+；**验收并发基线 10–20 @ 10.10.4.71**（与生产预算闸**双轨**：验收验证能力上限、生产按 K_max≈8 预算闸管活跃数，2026-12-08 拍板，见 §13.1）；超预算 LRU 先睡、无可睡才 503（§7.4）；50 并发是硬件里程碑不是软件任务 | 评审 §5.1（S：容量实测）、决策会、#61（D）、#36 定版（D） |
| 角色模型 | 单 `admin` 角色，`users.role` 枚举（`admin`/`user`），≤2 个 active 管理员，不做复杂 RBAC | A1（D） |
| 首管引导 | 一次性 CLI `create-first-admin`；仅 `users` 空时成功，重跑拒绝，无默认密码 | A2（D，机制承 #29 S） |
| 认证 | 本地账号/密码（Argon2id）；不接 SSO/LDAP/MDM/公司 CA；v2 不强制 MFA | handoff §3.2、F2（D） |
| 传输层 | **长期内网 HTTP**（2026-12-08 维护者拍板，IT 不配合）；TLS 降为**可选加固**、不再是上线门禁；`dsh_sid` 降级 cookie 为生产常态；内网明文风险已接受（§16 风险 3），外网暴露受物理网关机限制 | F1（D，2026-12-08 改判）、#32（S）、#35 拍板（D） |
| 插件策略 | 全局唯一 desired 状态（`plugin_policy` 表）→ provisioner 实例启动前渲染 profile patch → applied；**下次启动收敛**，即时 fan-out 列 v3 候选 | D1（D）、#33（S） |
| 管理员实例 | 前置 deny **不豁免**（管理员管理插件只走 /admin 写 policy 表）；provisioner 模板不分叉 | D2（D，2026-12-07 维护者明确） |
| 管理员文件面 | 只读列表/预览/下载（≤50 MiB）+ 受控写 `_admin-uploads/`、`_admin-trash/`；不直接覆盖用户原文件；v2 不做完整删除/重置工作区 | handoff §3.3、C1（D）、#31（S） |
| 迁移 | 复制式：v1 数据复制给首管，v1 卷只读保留 30 天回滚点；v1 cookie 全局失效 | E2（D） |
| 批量导入 | `create-users --from users.csv`（随机初始密码 + 首登强制改密）；不做组织架构 | E1（D） |
| 数据落点 | DSH 数据卷放 `/data`（根盘只剩 94G）；每实例 cgroup 限额（共享机） | 评审 §5.1（S） |
| 动态活跃 | 睡/醒 = `docker stop/start`（保端口/secret/卷）；T_idle 30min + 忙碌闸 + liveConns=0 硬条件；RAM 预算 12 GiB / K_max≈8 / 每容器 2 GiB；always-on 仅首个管理员 | #61 定版（D）、#36（S） |

### 1.3 明确不做（v2）

- 即时插件 fan-out（owner 会话持有 + 五态状态机 + 补偿回滚）——列 v3 候选。
- warm pool 预热实例池——按需唤醒 + 透明重试，#36 实测延迟后维护者不满意再独立增量。
- 专门「唤醒中」页——透明重试 + 客户端原生重连（#61 第 3 条）。
- `docker pause`/CRIU 作睡/醒原语——pause 不释放 RAM；CRIU 在 WSL2/stock Docker 不可用（#61）。
- CPU/网络阈值忙碌近似——漏判等 LLM 的低 CPU 忙碌、误判启动突发；用 `/api/session/list` 的 `running` 布尔（#61 第 7 条）。
- provisioner 用 v2 API 凭据轮询——内存态、socket 关闭即撤销；用 v1 cookie 代签（#61 第 9 条）。
- always-on 扩到 VIP/多管理员——仅首个管理员（#61 第 5 条）。
- MFA / `login_challenges` 表——缓建；补偿控制 = 强密码 + 登录限速（源 IP 限制不做：内网全放开，2026-12-08 拍板）。
- 组织架构 / 按用户或组的插件策略例外（D3）。
- `roles`/`user_roles` 通用 RBAC 双表、`instance_credentials` 表（B 方案专用，A 不需要）。
- 审计 hash chain / 远端镜像——列生产加固项；v2 只做字段齐全的 JSONL（§12.2）。
- 硬配额——10.10.4.71 ext4 未开 project quota（S），v2 只做 `du` 软限展示/告警。
- 离职流程工具化——v2 只做文档约定：停用账号 + 工作区归档或移交（A5）。
- 用户站内通知（插件被禁等）——只入审计（D4）。
- 原生 Plugins 页 UI 隐藏 / 自定义 `dsh-web-app` bundle——接受「可见但被拒」403/409（D2）。
- PWA 离线、file-bridge——rc.5 无 SW、file-bridge 未实现（S）。
- K8s/Swarm——单台 Linux Docker Compose 足够 10–20 并发（S，#25）。
- 主机防火墙/SSH/既有服务端口配置变更——IT 管辖，维护者拍板不动（2026-12-08）；内网全员可访问 DSH 端口，安全由应用层授权保证（§12.1）。
- 常规备份排期与 RPO/RTO 承诺——暂不做（2026-12-08 维护者拍板，风险显式接受，§13.4/§16 风险 15）；迁移步骤 1 的一次性回滚副本仍保留（§11.1）。

---

## 2. 术语

| 术语 | 含义 |
|---|---|
| 平台网关（gateway） | 中央唯一登录入口 + `/admin` 管理 API/UI 的服务；不持有任何 DSH 实例 secret，不在用户数据路径上 |
| 前置代理（front proxy） | 每用户端口的反向代理层（Caddy），执行路径 deny 与唤醒拦截；TLS 终止为可选加固（长期 HTTP，§5.5）；由 provisioner 从同一模板生成路由 |
| provisioner | 唯一持 Docker socket 的控制面组件：创建/启停/重建用户实例、分配端口、预写凭据、渲染 profile patch、维护前置路由 |
| 实例（instance） | 一个用户的一个 DSH 容器 + 其 DSH_HOME 卷 + 终身端口 |
| authority | DSH cookie 的签发域：HTTP 下 = `host:port`。换端口 = 换 authority = cookie 全失效 + PWA 重装 |
| desired / applied | 插件策略两态：中央 `plugin_policy` 表为 desired；provisioner 渲染进 profile 后随实例下次启动成为 applied |
| 首管 | 首个管理员，v1 数据的迁入者，由一次性 CLI 创建 |
| `session_epoch` | `users` 表单调计数；停用/删除/改密/改角色时 bump，平台会话校验失败即登出（S，#29） |
| 运行态（running）/ 停止态（stopped） | 实例进程在跑、占 RAM / 进程已退出、RAM 已释放但身份、数据、凭据在卷、可随时恢复；停止态 ≠ OS 睡眠（#61，根 `GLOSSARY.md`「生命周期」节） |
| 动态活跃集（active set） | 某时刻运行态实例的集合；策略目标 = 只为「正在用」的用户付 RAM（#61） |
| 空闲停止（idle-stop）/ 唤醒（wake） | 超 T_idle 无活动且无忙碌时停实例释放内存 / 把停止态实例恢复运行并让回来的浏览器无感接上（#61） |
| 忙碌闸（busy-gate） | `running=true` 或 `pendingInput` 非空即忙碌、不睡；即使无人连着（#61 第 7 条） |
| RAM 看门狗（RAM watchdog） | 实测运行态总内存超预算 → LRU 停最久不活跃者兜底（#61 第 4 条） |
| T_idle / liveConns / K_max | 30min 无活动阈值 / 前置代理按用户数的 ESTABLISHED 连接数 / 运行态实例上限（≈8，待校准）（§7.4） |

---

## 3. 拓扑与隔离模型

### 3.1 拓扑 A 与三条硬性安全前提

拓扑 A（S，#25/#30）：每用户独立 DSH 容器；每用户独立端口作为 authority；平台网关登录成功后 302 到用户端口，浏览器直持该实例的 `dsh-auth-*` cookie；网关零 DSH secret、不跨用户注入。备选方向（子域/单源反代 B/共享进程 C）的否决理由见评审报告 §3.1，B 留作端口管理不可承受时的降级方向。

以下三条是 A 拓扑下的**安全边界本身**，任何实施票不得削弱（D，评审 §3.1）：

1. **路径拒绝必须落在每个用户端口的前置代理上。** 登录 302 之后浏览器直连用户端口，中央网关不在数据路径上；`/api/pluginManager/*`、`/api/admin/plugins/*`、`/plugins/events` 的 deny 只能由前置代理执行（S，#34：rc.5 单 owner，任何有效 cookie 都能直接 `setPluginEnabled`/`installBundle`；`/plugins/events` 未认证泄露插件图）。全部前置路由由 provisioner 从**同一模板**生成，并有一致性校验（CI 断言 + 启动重放校验，§7.3）；任何一份漏配 = 该用户可绕过平台管控。
2. **DSH 容器端口一律不发布到宿主机之外**，只走 compose 内部网络到前置代理；对外发布端口的只有前置代理（用户端口池）与网关（平台端口）。v1 已有同款边界，v2 继承并显式化。
3. **用户↔端口映射终身稳定**，存 Postgres `instances.port`（唯一约束）。换端口 = 换 authority = 该用户 cookie 全失效 + PWA 重装重登（S，#32）；实例重建、宿主机迁移、备份恢复都必须保号。

### 3.2 隔离边界

| 边界 | 机制 | 等级 |
|---|---|---|
| 对话隔离 | 每用户独立 DSH_HOME（容器内 sessions/storages/attachments/credentials 都在 DSH_HOME）；管理面任何组件不挂 DSH_HOME、不持 DSH cookie、不代理 session API；启动/CI 断言挂载表 | S（#34/#31） |
| 工作区隔离 | 共享 workspace 根 `/data/workspaces/` + 每用户子目录（目录名 = 不可变 `users.id`）；用户容器只挂自己的子目录 | S（#31） |
| 进程/文件隔离 | 每用户独立容器；**隔离边界 = 挂载拓扑，不是 uid**：镜像内 DSH 全跑 uid 1000，误配双卷实证可跨读他人 0600 凭据（#36 step1 FINDING）；CI/启动断言每用户容器只挂自己的 workspace 子目录与 DSH_HOME 卷 | S（#36 step1，2026-12-08 定版） |
| 平台数据 | 独立 Postgres 容器（不与既有业务库混用），compose 内部网络，端口不发布 | S（handoff §4） |
| 控制面 secret | provisioner 预写的 `.credentials.yaml` browser-session secret 只在 provisioner/前置层与实例卷内；中央网关零 secret | D（评审 §3.2） |

---

## 4. 组件图

```
                         ┌────────────────────────────── 10.10.4.71 ──────────────────────────────┐
 浏览器 ──:38000──────▶  │ platform-gateway（登录/会话/302 跳转/admin API+UI 前端；零 DSH secret）  │
                         │        │ SQL                     │ 文件操作代理                          │
                         │        ▼                         ▼                                     │
                         │   postgres:19-alpine        admin-files 服务（独立容器；                 │
                         │   （7 表；端口不发布）        只挂 /data/workspaces :ro + 受控写路径；     │
                         │        ▲                     不挂 DSH_HOME；openat2 containment）        │
                         │        │ SQL                                                           │
                         │   provisioner（唯一持 Docker socket；端口分配/实例生命周期/               │
                         │        │        凭据预写/profile patch 渲染/Caddy 路由维护）             │
                         │        │ docker API            │ admin API（route JSON）                │
                         │        ▼                       ▼                                       │
                         │   dsh-alice … dsh-zoe      front-caddy（发布 :38001–:38999；             │
                         │   （每用户容器；端口不发布；  每端口一组同模板路由：deny 列表 +            │
                         │    只挂自己的 workspace 子目录 反代到对应 dsh 容器；TLS 终止可选 §5.5）      │
                         │    与 DSH_HOME 卷）                                                     │
                         └─────────────────────────────────────────────────────────────────────────┘
 浏览器 ──:38001–38999──────────────────────────────────────────▲（登录 302 后直连自己的端口）
```

| 组件 | 职责 | 不做什么 |
|---|---|---|
| platform-gateway | 平台登录/会话（§5）、302 跳转、`/admin` 管理 API 与 UI 前端、中央审计写入 | 不持 DSH secret；不代理任何用户实例流量；不挂 workspace |
| admin-files | 管理员文件面：只读浏览/预览/下载 + 受控写（§9） | 不挂 DSH_HOME；不转发 `workspaceFiles.*`（S，#34：允许绝对路径） |
| provisioner | 实例创建/启动/停止/重建（固定模板）、端口分配、`.credentials.yaml` 预写、`cordis.patch.yml` 渲染、front-caddy 路由增删与重启重放、活动追踪 + 睡眠调度 + 按需唤醒 + RAM 预算闸（§7.4） | 不给任何组件提供跨用户数据读取 |
| front-caddy | 用户端口池发布；每端口同模板路由（deny + 反代 + `handle_errors` 唤醒拦截 §7.2）；可选 TLS 终止 + `Set-Cookie` 补 `Secure`（仅加固启用时，§5.5） | 不做认证判断（认证在 DSH 实例内）；不显式 `header_up Host`（S，#30：丢端口 → Origin 403） |
| postgres | 平台 7 表（§6） | 不存 DSH 对话历史（S，#29） |
| dsh-\<user\> | 该用户的完整 DSH rc.5 | 不挂 Docker socket；不发布端口；只挂自己的 workspace 子目录与 DSH_HOME 卷 |

端口规划（D，可调整但须回写）：平台入口 **38000**；用户端口池 **38001–38999**（38000–38999 已实测全空闲，S）。v1 的既有端口在迁移期保留至 §11 步骤⑤。

---

## 5. 认证与授权

### 5.1 平台会话（gateway ↔ 浏览器）

承 #29（S）并拍板（A1–A5）：

- 密码哈希：Argon2id `m=19456 KiB, t=2, p=1`；密码 ≥10 字符，不强制复杂度（A3）。
- 会话：256-bit CSPRNG token，DB 只存 SHA-256；cookie `HttpOnly/SameSite=Strict/Path=/`；30 分钟 idle / 8 小时 absolute。**长期生产形态 = 内网 HTTP（2026-12-08 拍板）**：`__Host-`/`Secure` 不成立，用降级名 `dsh_sid` + 其余属性不变；代码保留「TLS 可用 ⇒ `__Host-dsh_sid` + `Secure`」单开关，供未来可选加固切换（§5.5）；明文传输风险已接受（§16 风险 3），降级开关两态测试仍必做（H-3）。
- 登录限速/锁定：`login_attempts` 表（阈值实施票定，D）。
- 撤销：停用/删除/改密/改角色一律 bump `users.session_epoch`，会话校验即失败（S）。
- 重置投递（无邮件内网）：管理员当面重置发临时密码，首登强制改密（A3）；批量导入同（E1）。
- MFA：v2 不做（F2）；`login_challenges` 缓建。

### 5.2 角色与管理员约束（A1/A5）

- `users.role ∈ {admin, user}` 枚举；active 管理员 ≤2：授予第二个以上 admin 时拒绝（D：约束在服务层 + DB 断言双写）。
- last-admin 保护：停用/删除/降级最后一个 active 管理员的操作在**同一事务内**检查并拒绝（返回 409）。
- 管理员身份是 per-admin 账号；`X-Admin-Token` 不作为人员身份（全实例共享静态值，无法区分人/单独撤销；S，#33/#34）。

### 5.3 首管引导：一次性 CLI（A2）

```
docker compose exec provisioner create-first-admin --username <name>
# 密码经交互提示或 --password-file <挂载文件> 提供；禁止 env/参数明文，不进镜像层
```

- 守卫：事务 + `pg_advisory_xact_lock` + 唯一部分索引，仅 `users` 表为空时成功；重跑拒绝（S 机制承 #29，验收 F-2）。
- 无默认密码；创建后写审计行。
- 与 DSH launch token 无关：launch token 是 DSH 进程自身的随机启动票据；本 CLI 只在平台库建首管账号行。
- 数据持久性：状态在 Postgres 命名卷 + 各实例 DSH_HOME/workspace 命名卷；容器重启/重建不丢；唯一丢数据操作是 `docker compose down -v`（写入运维文档，§13.4）。

### 5.4 实例凭据：provisioner 预写，替代 URL token 流

原型（#30）的 `docker logs` 抓 launch token → `302 /?token=...` 流有三个弱点：token 进 URL/访问日志/浏览器历史；launch token 进程生命周期内可重复 exchange（S）；抓日志脆弱。**v2 规范流**（D，评审 §3.2；#36 step1 verify A/B 已实证并定版）：

1. provisioner 创建实例时生成 32B browser-session secret，**直接预写**该实例 DSH_HOME 的 `.credentials.yaml`（`client-connection/browser-session`，格式 S #34），0600，不落任何共享卷。
2. 平台登录成功后，gateway 发一次性跳转票据（Postgres `sessions.handoff_token` 一行记账：单次使用、60s TTL、用后即焚），302 到 `http://<ip>:<port>/?handoff=<token>`（长期 HTTP 形态；若启用 TLS 加固则为 https，§5.5）。
3. 前置代理层的凭据端点完成一次性 exchange：校验票据（查库核销）→ 用该实例 secret 代签 `dsh-auth-<sha256(authority)>` cookie（代签可行性 S #34）→ `Set-Cookie` → 302 到 `/`。secret 只在 provisioner/前置层，不进中央网关（网关只发票据、不见 secret），与 A 的「网关零 secret」原则一致。
4. 降级路径（未触发：#36 step1 已实证预写可行；保留为应急预案）：回退原型 token 流，但必须满足评审 §5.4：前置日志脱敏、平台侧一次性记账、`.credentials.yaml` 0600。回退须回写本规格。

`handoff` 票据经 URL 但单次即焚且不进日志（前置 deny 日志记录 query 脱敏，§12.2）；相比原型 launch token（可重复 exchange），窗口收窄为一次（D）。

**控制面轮询凭据（#61 第 9 条，D）**：provisioner 的忙碌轮询与唤醒后探活使用 **v1 owner cookie**——从该用户卷内 `.credentials.yaml` 的 browser-session secret 离线代签（S #34、#36 step1），**跨 stop/start 存活、不重发**；**不用 v2 API 凭据**（内存态、socket 关闭即撤销，每次重启都得重取 launch token，S `research/dsh-idle-wake-signals.md` §2.4）。代签 = 持有 owner 能力：secret 只在控制面，按最高敏感度保护（§12.3、§16 风险 6）。

### 5.5 TLS 形态（F1 改判：可选加固，非上线门禁；2026-12-08 维护者拍板）

- **生产形态 = 长期内网 HTTP**：外网暴露受物理网关机限制，内网全员可访问；密码/session 内网明文的风险**显式接受**（§16 风险 3）。公司 CA/MDM/内网 DNS/公网 ACME 路线排除（IT 不配合）。
- 若未来启用加固：自签 IP-SAN 证书（一次性信任，每台设备装一次根证书），终止在 **front-caddy**（用户端口）与 gateway（平台端口）；单张证书复用于全部端口（S，#32：公网 CA 不签内网 IP）。
- DSH 实例自身始终明文 HTTP（compose 内部网络）；启用加固时 `Secure` 由前置反代在 `Set-Cookie` 上补写（S，v1 Caddy 同款；#34：DSH 的 `Secure` 只看自己的 listener）。
- 启用 TLS = origin 变化：全部 `dsh-auth-*` 失效、PWA 重装重登（S，#32）——切换窗口必须提前公告，先按 H 组演练一次完整验收（可选，§16 风险 4）。

---

## 6. 数据模型（Postgres，7 表）

承 #29 的 8+3 表裁剪（评审 §4.2，D）：**删** `instance_credentials`（B 方案专用）、**折叠** `roles`+`user_roles` → `users.role` 枚举、**缓建** `login_challenges`。完整 DDL 见 `research/multi-user-data-model.md`（branch `research/multi-user-data-model` @ `0f90479`，已在 `postgres:19-alpine` 验证，S）；实施时按本节裁剪。

| 表 | 关键列（规范性） | 说明 |
|---|---|---|
| `users` | `id`（不可变，作 workspace 子目录名）、`username` 唯一、`password_hash`、`role ∈ {admin,user}`、`status ∈ {active,disabled,deleted}`、`session_epoch`、`must_change_password`、`created_at`、`last_active_at`、`deleted_at`、`purge_after` | 删除 = 30 天墓碑：`status=deleted` + `deleted_at`，到期由回收任务置 `purged`（A4） |
| `sessions` | `id`、`user_id`、`token_sha256`、`epoch`（签发时 `session_epoch` 快照）、`expires_idle`、`expires_absolute`、`handoff_token`（一次性跳转票据，nullable，60s TTL） | 只存 SHA-256；epoch 不匹配即失效 |
| `workspaces` | `user_id`、`root_path`（`/data/workspaces/<users.id>`）、`status ∈ {active,pending_purge,purged}`、`purge_after` | `root_path` 与 `instances.dsh_home_path` **分离是存储层边界**（S），不得合并 |
| `instances` | `user_id`、`port` 唯一（38001–38999，终身稳定）、`container_name`、`dsh_home_path`、`state ∈ {stopped,starting,running,unhealthy}`、`last_started_at`、`last_http_activity_at`（front 访问日志按用户归因）、`always_on`（bool，仅首管 true） | 端口分配器唯一真源；重建/恢复保号；睡眠调度读 `last_http_activity_at`/`always_on`（§7.4，D） |
| `plugin_policy` | `plugin_id`（PK，全局唯一）、`enabled`、`reason`、`operator`（人类管理员 `users.id`）、`updated_at` | desired 状态唯一权威（D1）；无 per-user 例外表（D3） |
| `audit_events` | `id`、`actor_user_id`（人类身份）、`action`、`target`、`detail JSONB`、`request_id`、`instance_id`、`outcome ∈ {ok,denied}`、`created_at` | 拒绝也记（§12.2） |
| `login_attempts` | `username`、`ip`、`attempted_at`、`outcome` | 限速/锁定用 |

DSH 对话历史**不入 Postgres**（S）；平台库不存任何对话内容或标题。

---

## 7. 网关与路由

### 7.1 登录流（规范性时序）

1. 浏览器 → `:38000/login`（gateway）；POST 凭据 → Argon2id 校验 + `login_attempts` 记账 + `session_epoch` 快照入 `sessions`。
2. 成功且 `must_change_password` → 强制改密页；否则 gateway `/launch` 先调 provisioner `/wake`（§7.4：实例不存在 → 按固定模板创建；`stopped` → 幂等 `docker start` + v1 cookie 探活到 healthy；预算闸见 §7.4）→ running 后走 3。**无专门「唤醒中」页**（#61 第 3 条）：显式登录由服务端等唤醒完成再 302；隐式回访靠边缘透明重试（§7.2）。
3. gateway 生成 `handoff_token`（单次、60s）→ `302 http(s)://<ip>:<port>/?handoff=<token>`。
4. front-caddy 该端口路由组把 `/?handoff=` 交给凭据端点：核销票据 → 代签 `dsh-auth-<sha256(authority)>`（30 天，S #34 默认）→ 302 `/`。
5. 此后浏览器与该端口直连（WebSocket `/api/remote.mux` 必须转发，S #34）；gateway 不在数据路径上。

401 行为：平台侧 401 回 `/login`；实例侧 401（cookie 失效/换端口）由 gateway 首页「进入我的实例」入口重走 3–4（D）。

### 7.2 前置代理路由模板（规范性）

每个用户端口一组由**同一模板**渲染的路由，模板内容（D，依据 S #34）：

```
deny（403，记审计）：
  /api/pluginManager/*        # 原生插件管理：任何 owner cookie 都可直接 setPluginEnabled/installBundle/removeBundle
  /api/admin/plugins/*        # admin 插件面（普通用户与管理员实例一律 deny，D2 不豁免）
  /plugins/events             # 未认证泄露插件图
handoff：/?handoff=<token> → 凭据端点（§5.4）
wake：handle_errors 502 503 → provisioner /wake/:user（幂等 start + v1 cookie 探活）→ 302 回原 URL（#61 第 10 条）
其余：reverse_proxy dsh-<user>:<内部端口>（保留默认 Host；禁止 header_up Host）
可选加固（§5.5，默认不启用）：tls <IP-SAN 证书> + Set-Cookie 补 Secure
```

管理员实例使用**完全相同**的模板（D2）：管理员管理插件只走 `/admin` 插件策略页写 `plugin_policy` 表，不需要原生 `/api/pluginManager/*`；模板零分叉。

### 7.3 动态路由管理与一致性（S 原型实证：#36 step1 verify D/H，2026-12-08 定版；生产 CI/运行时断言为 M2 实现项）

- 机制：provisioner 经 **Caddy admin API** 增删路由（评审 §3.3 推荐 1）；不手写静态 block；Caddy 开 `autosave`，且配置真源 = Postgres `instances` 表——Caddy 重启/重建后 provisioner 全量重放。
- 一致性断言（安全边界，CI + 运行时双份）：
  - CI：模板渲染函数对样例用户输出与 golden file 逐字节一致；
  - 运行时：provisioner 定期 GET Caddy config，断言每个已发布端口的路由组含全部 deny 项，缺失即告警并自动修复重放；
  - 验收 C-4（§14）：对任意用户端口直发 `POST /api/pluginManager/setPluginEnabled`、`GET /plugins/events` 必须 403 且落审计。

### 7.4 实例生命周期与动态活跃（#61 定版 10 条；实测 S #36 step1/step2，2026-12-08 定版）

**原语**：睡/醒 = `docker stop/start`（保端口/secret/卷；非 OS 睡眠，无 pause/CRIU）。睡眠不丢数据；唤醒**免重登录**——v1 cookie 无状态 HMAC + 签名密钥在卷（S `research/dsh-idle-wake-signals.md` §2.2；#36 verify I/J 实证 stop/start 后旧 cookie 仍 200）。

**活动追踪**（provisioner 每 30s 轮询，三信号，#61 第 7/8 条）：

1. `liveConns`：前置代理容器内 `netstat` 按用户容器 IP:内部端口数 ESTABLISHED（S 原型实证；访问日志对挂着的 WS 有盲区，netstat 补）。
2. 忙碌闸：持 v1 owner cookie（§5.4）对每个 running 用户 `POST /api/session/list`：`running=true` **或** `pendingInput` 非空（等用户输入/审批）即忙碌（S rc.5 源码：`running` 覆盖整个 turn，含等 LLM 返回的低 CPU 窗口）。
3. `lastHttpActivity`：front 访问日志按用户归因（HTTP 完成才记），写 `instances.last_http_activity_at`。

**睡眠硬条件**（三条同时满足，#61 第 8 条）：`liveConns=0` **AND** 无忙碌会话 **AND** `now − lastHttpActivity > T_idle`（**T_idle = 30min**，与平台会话 idle 对齐；#61 已拍板，改动须回写本规格）。开着空闲标签页 = 人在场，**不睡**；浏览器关了但 agent 在跑，**绝不睡**（硬要求，#61 第 2 条）。maintenance 盲区接受（§16 风险 12）。

**always-on 白名单**：**仅首个管理员**（#61 第 5 条）；其余用户（含其他管理员）一律参与 idle-stop。

**唤醒流**（#61 第 10 条）：显式 gateway `/launch` 先 `/wake`；隐式边缘 `handle_errors` 502/503 → provisioner `/wake/:user`（幂等 `docker start` + v1 cookie 轮询探活到 healthy）→ **302 回原 URL**。开着的标签页靠客户端**无限自动重连**兜底（cap 500ms→10s，S rc.5 源码；71 boot 均值 8.6s 在窗口内），start 后 ≤10s 自动恢复、免重登录；**无专门「唤醒中」页**（#61 第 3 条）。`/wake` 语义 = 确保 running，含首次创建（D）。

**预算闸**（#61 第 4/6 条）：RAM 预算 **12 GiB**、**K_max≈8**（按活跃 1.5 GiB/人估算；idle 322 MiB 已实测定版，活跃峰值未测，终值由生产 RAM 看门狗校准，§16 风险 11）；**每容器 2 GiB 硬上限**（`--memory 2g`；#36 step2 曲线在 1g 限额下实测定版，限额只影响天花板不影响 idle 实测值，注意口径差异）；**RAM 看门狗**：实测运行态总内存超预算 → LRU 停最久不活跃者。超预算新唤醒：**LRU 先睡**腾位；无可睡（全 always-on 或忙碌/开页）才 **503 + Retry-After** 拒绝。

**健康检查**：provisioner 周期探活，`unhealthy` 自动重启（数据在卷，重启不丢，S）；连续失败告警。

**体验预算基线**（S #36，2026-12-08 定版）：71 隔离 10 并发 ramp 11.5s、boot 均值 8.6s（6.4–9.8s）、idle 322 MiB/实例；本地 3 并发 boot 均值 25.1s、idle 326 MiB（仅参考，不作权威）。本地主机不跑 10 并发（维护者拍板），权威曲线以 71 为准。

**明确不做**：warm pool（§1.3）、专门唤醒中页、pause/CRIU、CPU 阈值近似、v2 API 凭据轮询（§1.3）。

---

## 8. 工作区与文件管理

### 8.1 目录布局（规范性）

```
/data/workspaces/                # 共享 workspace 根（host bind 或单 volume；S #31：每用户独立 volume 在 100+ 用户不可管理）
  <users.id>/                    # 每用户子目录，目录名 = 不可变 user id
    ...用户文件...
    _admin-uploads/              # 管理员受控写入唯一落点
    _admin-trash/                # 管理员移入的回收站（每用户独立，C1）
/data/dsh-homes/<users.id>/      # 每用户 DSH_HOME 卷（sessions/storages/attachments/.credentials.yaml）
```

- 用户容器只挂 `/data/workspaces/<users.id>` 与自己的 DSH_HOME 卷；**永不**把 DSH_HOME 或其父目录注册成 workspace（S #34）。
- 管理员服务 uid/gid 1000；DSH 文件 0600；不用 `DAC_OVERRIDE`、不用 daemon 级 userns-remap（S #31）。生产必须 Linux（rc.5 在 Windows 不校验 `.credentials.yaml` ACL，S）。

### 8.2 管理面挂载拓扑（S #31，D 保留双容器）

- admin-files 读容器：常开，workspace 根 `:ro`；只读列表/预览/下载，每次访问记审计。
- admin-files 写容器：默认关闭，仅执行上传到 `_admin-uploads/`、移入 `_admin-trash/`、恢复；独立挂载点。
- 评审 §4.5 的单容器简化列为**可选实现**（防御纵深换部署面）；无论哪种，以下硬要求不变：不挂 DSH_HOME、启动/CI 断言挂载表（出现 DSH_HOME 拒绝启动）、openat2 containment。

### 8.3 路径安全（规范性，S #31 已本地实证 symlink 逃逸）

- 所有文件访问用 `openat2` fd-relative + `RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS`；禁止 `realpath` + 前缀比较（TOCTOU）。
- 绝不转发 DSH 的 `workspaceFiles.read/readBytes/stat`（允许 workspace 外绝对路径，S #34）；管理端自做 containment。
- 恢复 `_admin-trash/` 文件遇同名：拒绝静默覆盖，提示改名（C1）。
- 预览/下载 ≤50 MiB（沿用 v1，C1）。

### 8.4 配额与保留期

- 配额：`du` 软限展示/告警（ext4 无 project quota，S）；阈值实施票定（D）。
- 用户删除：`workspaces.status=pending_purge` + `purge_after=deleted_at+30d`（A4）；到期物理清除前可恢复；清除动作记审计。

---

## 9. 插件全局策略（D1–D4）

### 9.1 两态状态机（规范性）

```
管理员在 /admin 插件策略页 toggle
  → 写 plugin_policy（desired；operator=人类管理员；reason 可选）
  → 记中央审计（前后值 + 生效方式=下次启动）
  → UI 提示「将在用户实例下次启动时生效」
provisioner 启动/重建实例前
  → 读 plugin_policy 全表 → 渲染该用户 profile 的 cordis.patch.yml → applied
```

- 无五态状态机、无补偿回滚、无跨实例事务（D1，砍掉 v2 最贵子系统；即时 fan-out 列 v3）。
- 渲染失败 = **该实例启动失败 + 告警**；不存在部分成功语义（D1 连带简化）。
- 渲染目标必须是 per-user profile 的 `cordis.patch.yml`；**禁止**用 `$DSH_HOME/cordis.patch.yml` 或 `--patch` 当 policy 载体（优先级高于 profile patch，会与 admin API 写入打架并返回 `overridden`，S #33）。
- 每用户 profile 独立可写（`prepareProfile()` 每次启动重写 `cordis.yml`，共享只读 profile 启动即失败，S #33）。

### 9.2 用户侧形态（D2/D3/D4）

- 普通用户与管理员实例的原生 Plugins 页**可见但被拒**：前置 deny（§7.2）→ 403；即便路径放行，受保护 toggle 也是 409（S #33）。不做 UI 隐藏。
- 「被管理员禁用」的原因只入审计，不做站内展示与通知（D2/D4）。
- 无 per-user/组例外：`plugin_policy` 全局唯一（D3）。

### 9.3 验收（对应 §14 D 组）

管理员 toggle → 已运行实例**不**变化；该实例下次启动后 patch 生效；`plugin_policy` 行含 operator 人类身份；审计含前后值；用户端口直发 pluginManager 请求 403 + denied 审计；管理员实例同样 403（不豁免）；渲染失败时实例不启动且告警。

---

## 10. 管理员 UI

### 10.1 页面清单（B2：四页 + 移动端）

| 页面 | 内容 | 备注 |
|---|---|---|
| 用户列表/详情 | §10.2 allowlist 字段；创建/停用/启用/删除/改密/授撤 admin；批量导入入口 | last-admin 与 ≤2 admin 约束在 UI 与 API 双层拒绝 |
| 工作区文件浏览 | 按用户进 §8 文件面：只读浏览/预览/下载 + `_admin-uploads/` 上传 + 移入/恢复 `_admin-trash/` | 每次访问审计 |
| 插件策略 | `plugin_policy` 全表 toggle + reason；显示「下次启动生效」 | 不显示任何实例运行态（applied 状态不是 v2 承诺） |
| 审计查询 | `audit_events` 按 actor/action/target/时间过滤 | 含 denied 记录 |

移动端：只读（用户列表/审计）+ 紧急停用账号；不做文件面（B2）。

### 10.2 可见字段 allowlist（闭合式，B1）

允许：用户名、显示名、角色、状态、创建时间、最后活跃、配额用量（`du` 软限）、会话数、最后登录 IP、审计记录。
**永不可见**：会话列表/标题/正文、DSH_HOME 任何内容。响应 schema 用闭合断言（新增字段必须显式改 allowlist + 过 CI，验收 C-5）。

### 10.3 账号操作联动（A4/A5，S #29 机制）

停用/删除/改密/改角色 → 同一事务：bump `session_epoch` + 清除该用户实例 `.credentials.yaml` 中 browser-session 记录（provisioner 执行）→ 平台会话与实例 cookie 双双失效。last-admin 停用/删除/降级 → 409 拒绝。

---

## 11. 迁移（v1 → v2）

### 11.1 六步（规范性，E2 复制式；验收 F 组）

1. **全量备份**：v1 `/data/workspaces/main` + 旧 DSH_HOME 卷 → `/data` 备份区；备份做抽查恢复验证。
2. **起 v2 栈** + `create-first-admin` 建首管（§5.3）。
3. **复制（非搬移）**v1 工作区与 DSH_HOME 数据到首管的卷；`.credentials.yaml` 权限 0600。
4. **provisioner 固定模板拉起首管实例**：终身端口写入 `instances`；登录验证数据完整。
5. **v1 凭据全局失效 + 停 v1**：清除 v1 实例 `.credentials.yaml` browser-session 记录（只停服不清，则 90 天 `dsh-auth-*` 仍有效，S #29/v1 §6.2）；v1 compose down（不 `-v`）。
6. **回滚点**：v1 卷只读保留 30 天；确认无误后归档删除。

### 11.2 批量导入（E1）

`create-users --from users.csv`（列：username, display_name, role 默认 user）：随机初始密码输出给管理员当面发放，`must_change_password=true`；逐行事务 + 失败行报告；导入写审计。不做组织架构。

---

## 12. 安全与审计

### 12.1 主机层边界（2026-12-08 维护者拍板：不动主机权限配置）

- 主机防火墙/SSH/既有服务端口配置归 IT 管辖，**不在 v2 规格范围内、不做变更**（维护者原话见 #35「维护者原话」区）。现状记录在案：root 密码 SSH 对 `0.0.0.0:22`、无 ufw/firewalld、既有 Postgres 5432 裸露全内网（S handoff §4）——按现状接受（§16 风险 14）。
- **内网全员可访问 DSH 端口（38000–38999），全部放开**；外网暴露受物理网关机限制。安全保证完全落在**应用层授权**：平台登录/会话（§5.1）、管理 API per-admin 鉴权与 allowlist（§5.2/§10.2）、跨用户 401（C-1）、前置 deny 模板一致性（C-4/D-7）、管理面 containment（C-3）——「不能通过未授权漏洞访问管理界面」是 M0 起的硬验收（B/C 组），不是主机扫描。
- v2 自己的 Postgres 容器**不发布端口**（compose 内部网络）——这是 v2 自身部署设计，不属于主机配置变更，保留为硬性要求（A 组断言）。

### 12.2 审计（D，评审 §4.4）

- v2 中央审计 = Postgres `audit_events` + 平台侧 JSONL 落盘，每条必含：**request id、instance id、人类管理员身份（per-admin，不是 `X-Admin-Token` 指纹）、拒绝也记（outcome=denied）**；内容操作 fail-closed（失败即拒绝并记录）。
- 记录范围：登录/登出/失败尝试、账号 CRUD 与状态变更、文件面每次读与每次拒绝、插件策略变更（前后值）、迁移各步、provisioner 生命周期动作、前置 deny 命中。
- handoff 票据与任何 token 不进日志（前置/gateway 日志 query 脱敏）。
- hash chain/远端镜像：列生产加固项，v2 不做（§1.3）。

### 12.3 凭据与 secret 清单

| secret | 持有者 | 落点 |
|---|---|---|
| 平台会话 token（SHA-256 后） | Postgres | `sessions` |
| 实例 browser-session secret（32B） | provisioner 预写 → 实例自身；provisioner 读卷内 secret 代签 v1 cookie 用于轮询/探活（#61 第 9 条） | 实例 DSH_HOME `.credentials.yaml` 0600；代签仅在控制面；**不进**中央网关、不进共享卷、不进日志 |
| handoff 票据 | Postgres（60s 单次） | `sessions.handoff_token` |
| Docker socket | 仅 provisioner | 用户容器一律不挂 |
| `X-Admin-Token` | 不作为人员身份 | 仅审计指纹（承 v1） |

---

## 13. 容量与部署

### 13.1 容量基线（规范性降档，S 实测）

- **v2 验收基线 = 10–20 并发 @ 10.10.4.71**（可用 RAM 15.7 GiB；10 并发 ≈ 4.3 GiB）。
- 50 并发 ≈ 21–22 GiB：**正式放弃**（2026-12-08 维护者拍板：近期不加 RAM、不上独立机；风险 9 按接受关闭）；100 idle ≈ 42–44 GiB 不可行——「100+ 账号」指账号规模，同时运行实例受动态活跃预算闸（§7.4：K_max≈8 + LRU + 503）约束。
- 单实例预算（本地基线）：idle 425–435 MiB、首启 18–27s、热启 7–8s、5 并行首启 116s（S #25/#30）。
- **71 隔离实测（#36 step2，2026-12-08 定版）**：10 并发 ramp 11.5s、boot 均值 8.6s（6.4–9.8s）、idle 322 MiB/实例（318–328）、峰值总 3245 MiB @43.5s（1g 限额下实测）。本地主机不跑 10 并发（维护者拍板），权威曲线以 71 为准。
- 动态活跃预算（§7.4，#61）：RAM 12 GiB / K_max≈8 / 每容器 2 GiB。**双轨口径（2026-12-08 维护者拍板）**：验收在 71 跑 **10–20 并发**验证能力上限（10 并发 idle 仅 ~3.2 GiB，可行）；生产活跃数由 **12 GiB 预算闸（K_max≈8）**约束。验收是能力测试、预算闸是运行时约束，两口径并存不矛盾；K_max 终值由生产看门狗校准（§16 风险 11）。

### 13.2 部署形态

- 单台 Linux（Ubuntu 22.04 同级）+ Docker Compose；平台组件（gateway/admin-files/provisioner/front-caddy/postgres）一个 compose 项目；用户实例由 provisioner 经 docker API 创建（固定模板：镜像、卷、cgroup 限额、内部网络、不发布端口）。
- K8s 仅多节点/HA/已有平台时考虑；Swarm 不推荐（S #25）。
- DSH 数据一律 `/data`（916G，738G free）；不放 `/var/lib/docker`（根盘仅 94G free）。

### 13.3 共享机约束

同机有 big data/devplatform/MES 负载：每实例 cgroup 限额必配；DSH 用户库独立 Postgres 容器，不混用既有业务库（S handoff §4）。

### 13.4 运维红线（写入运维文档）

`docker compose down -v` = 毁数据（Postgres + 全部实例卷）。**常规备份暂不做**（2026-12-08 维护者拍板，风险显式接受，§16 风险 15）：无 RPO/RTO 承诺，`down -v`/盘坏即数据永久丢失；唯一兜底 = 迁移步骤 1 的一次性回滚副本（§11.1，v1 卷只读保留 30 天）。升级 DSH 版本 = 重跑 §16 S 级接缝验证 + 维护窗口（插件策略本就是下次启动收敛，天然适配维护窗口）。

---

## 14. 验收清单

> 每条实施票的 DoD 必须引用本清单条目编号。U 级数据（并发曲线等）已回填 #36 实测并**定版**（2026-12-08 维护者点头，#36 已关）；本清单可执行完整。

### A. 拓扑与部署

- A-1 compose up 后：仅 38000 与 38001–38999 池中已分配端口对外可达；`docker port dsh-<user>` 为空（端口不发布）。
- A-2 创建 2 个用户：`instances.port` 唯一且 ∈ 38001–38999；删除重建实例后端口不变（保号）。
- A-3 平台组件挂载断言：gateway/provisioner/front-caddy/postgres 均不挂任何 DSH_HOME；admin-files 挂载表出现 DSH_HOME 即拒绝启动。

### B. 认证与账号

- B-1 `users` 空时 `create-first-admin` 成功；重跑拒绝；密码不出现在 env/镜像/日志/命令行历史。
- B-2 登录成功发 `dsh_sid`（长期 HTTP 生产形态）/`__Host-dsh_sid`（仅 TLS 加固启用时）；30min idle、8h absolute 生效；错误密码进 `login_attempts` 且触发限速。
- B-3 临时密码首登强制改密；改密后旧会话全失效（`session_epoch`）。
- B-4 授予第 3 个 active admin 被拒；停用/删除/降级最后一个 active admin 返回 409。
- B-5 停用用户后：平台会话立即失效 + 该实例 `dsh-auth-*` 失效（browser-session 记录已清）+ 实例被 stop。

### C. 隔离与不可见（对应 #23 六条）

- C-1 alice 的 `dsh-auth-*` 打 bob 端口 = 401（S 已实证，回归项）；bob 打 alice 同。
- C-2 管理员经任何平台 API 请求用户会话列表/标题/正文 = 404/403 且落 denied 审计。
- C-3 用户在 workspace 建 `evil -> /etc` symlink：管理面读取被 openat2 拒绝并审计；绝对路径请求（`/data/dsh-homes/...`）被 containment 拒绝。
- C-4 任意用户端口直发 `POST /api/pluginManager/setPluginEnabled`、`GET /api/admin/plugins/*`、`GET /plugins/events` = 403 + denied 审计；**管理员自己的端口同样 403**。
- C-5 管理 API 用户对象响应字段 = §10.2 allowlist 闭合集合（schema 断言，多一个字段即 CI 失败）。
- C-6 跨用户文件隔离：alice 容器内 shell 读不到 `/data/workspaces/<bob-id>` 与 bob 的 DSH_HOME；实证方法 = 挂载审计 + 误配双卷跨读探针（#36 step1 verify F/FINDING：边界 = 挂载拓扑，不是 uid）。

### D. 插件策略（对应 #26 七条）

- D-1 管理员 toggle off → `plugin_policy.enabled=false` + 审计含前后值与 operator；运行中实例行为不变。
- D-2 该用户实例下次启动：渲染的 profile `cordis.patch.yml` 含对应 disabled 项；插件确实未加载。
- D-3 `$DSH_HOME/cordis.patch.yml` 与 `--patch` 未被用作 policy 载体（代码断言 + CI）。
- D-4 渲染失败注入：实例不启动、`state` 不置 running、告警产生、其他实例不受影响。
- D-5 用户在原生 Plugins 页看到插件但操作 403/409；无「被管理员禁用」站内提示。
- D-6 两个管理员并发 toggle 同一插件：最终态 = 后写者，两条审计都在。
- D-7 全部前置路由组与模板 golden file 一致（运行时断言 + CI）。

### E. 工作区与文件面

- E-1 管理员上传落 `_admin-uploads/`；移入 `_admin-trash/` 后用户目录不可见原文件；恢复遇同名拒绝并提示改名。
- E-2 `_admin-trash/` 30 天到期清除（可用时钟加速测试）；清除有审计。
- E-3 预览/下载 >50 MiB 被拒；每次读/拒均有审计行（含 request id、instance id、人类身份）。
- E-4 `du` 软限超阈值在用户详情页告警展示；无硬阻断承诺。

### F. 迁移（对应 #24 七条）

- F-1 六步迁移演练（可用缩样数据）：首管登录后 v1 会话与工作区完整可用。
- F-2 迁移后 v1 端口的 90 天 `dsh-auth-*` cookie 请求 = 401（browser-session 已清）；v1 卷 30 天只读保留且未被修改（mtime/哈希抽查）。
- F-3 迁移步骤 1 回滚副本抽查恢复成功（一次性迁移兜底，非定期备份——常规备份暂不做，§13.4）；迁移每步有审计行。
- F-4 `create-users --from users.csv` 导入 10 用户：全部 `must_change_password=true`；失败行不污染成功行。

### G. 容量与生命周期

- G-1 10 实例并行拉起（**71 隔离环境**，本地不跑 10 并发）：内存/时间曲线记录（#36 step2 已回填并定版：ramp 11.5s / boot 均值 8.6s / idle 322 MiB / 峰值总 3245 MiB）；cgroup 限额生效（2 GiB 上限，超限实例被限不被杀宿主）。
- G-2 登录未运行实例 → `/wake` → running 后自动进入；**无专门唤醒中页**；首启 ≤30s 预算（71 实测均值 8.6s，本地基线 18–27s）。
- G-3 睡眠硬条件：空闲 >30min（测试可缩短）**AND** liveConns=0 **AND** 无忙碌 → stop；回访边缘 502→`/wake`→302 回原 URL，旧标签页 ≤10s 自动恢复、**免重登录**。
- G-4 预算闸：K_max 打满且全忙碌/开页（无可睡）→ 新唤醒 **503+Retry-After**；有可睡 → **LRU 先睡**再唤醒成功；RAM 看门狗实测超预算触发 LRU；不 OOM 宿主。
- G-5 Caddy/front 重启后 provisioner 全量重放路由，deny 断言（D-7）仍通过（模板含 wake 路由）。
- G-6 忙碌闸：浏览器关闭但 agent 在跑（`running=true`）→ **不睡**；`pendingInput` 非空（等输入/审批）→ **不睡**；开着空闲标签页（liveConns>0）→ **不睡**。
- G-7 always-on：首管实例空闲也不睡；其他管理员正常参与 idle-stop。
- G-8 唤醒幂等：并发 `/wake` 同一用户 → 单次 `docker start`；探活用 v1 cookie，跨 stop/start 不重发。

### H. TLS 演练（可选加固；2026-12-08 起非上线门禁）

- H-1（仅启用加固时执行）自签 IP-SAN 证书挂 front-caddy + gateway：全流程（登录→handoff→WS→PWA 安装）通过；`Set-Cookie` 均含 `Secure`；cookie 名为 `__Host-dsh_sid`。
- H-2（仅启用加固时执行）从 HTTP 切 TLS：旧 `dsh-auth-*` 全部失效、重新 handoff 后恢复；公告文案演练过一次。
- H-3（必做）`__Host-`/`Secure` 降级开关（§5.1）两态互斥且各有测试——HTTP 是长期生产常态，开关行为必须锁死。

---

## 15. 实施顺序（交 #27 拆票）

| 里程碑 | 内容 | 验收 | 前置 |
|---|---|---|---|
| **M0 应用层授权基线** | §12.1：v2 Postgres 不发布端口；应用层授权验收基线（主机防火墙/SSH 不动，IT 管辖，2026-12-08 拍板） | B/C 组授权用例 + A 组端口断言 | 无（F3 源 IP 已拍板：内网全放开） |
| **M1 认证与用户** | Postgres 7 表、gateway 登录/会话/限速、`create-first-admin`、`create-users`、用户 CRUD API、`session_epoch` 联动 | A-3、B 组 | M0 |
| **M2 工作区与路由（provisioner 核心）** | 端口分配器、实例模板创建/启停/重建/健康检查、`.credentials.yaml` 预写 + handoff exchange、front-caddy 动态路由 + 重放 + 一致性断言 + wake 拦截、活动追踪（liveConns/忙碌闸）、睡眠调度（T_idle 30min）、按需唤醒（`/wake`）、RAM 预算闸（LRU/看门狗） | A-1/2、C-1、G 组 | M1；#36 已定版关票（2026-12-08） |
| **M3 管理员** | /admin UI 四页、admin-files 双容器（或可选单容器）、openat2 文件面、配额展示、中央审计与查询页、移动端只读 | C-2/3/5、E 组 | M2 |
| **M4 插件策略** | `plugin_policy` 页与表、provisioner 启动前渲染、deny 模板全量下发、审计前后值 | C-4、D 组 | M2（渲染依赖 provisioner）、M3（UI） |
| **M5 迁移与验收** | v1→v2 六步迁移实弹、容量实测复核 G-1 阈值、全量验收清单跑通（H-1/H-2 仅 TLS 加固启用时；F3 四问已拍板关闭） | F、G 组 + H-3 | M1–M4 |

拆票规则（承 v1 §13.2 惯例）：每张实施票引用本规格章节号 + 验收条目编号；U 级项在对应里程碑内必须先 spike 关闭再实现。

---

## 16. 风险与未决项（显式列出，不隐藏）

| # | 风险/未决 | 等级 | 关闭处 |
|---|---|---|---|
| 1 | ~~F3 三项 IT 门禁未答复~~ **已关闭（2026-12-08 维护者拍板，IT 不配合、四问自答）**：①源 IP = 内网全放开、主机权限配置不动（§12.1）②TLS = 长期内网 HTTP、降为可选加固（§5.5）③硬件 = 不加 RAM/不独立机、双轨基线定案（§13.1）④备份 = 暂不做、风险显式接受（§13.4） | D（已拍板） | 已关闭；#35 |
| 2 | #36 五项验证**已实证、回填并定版**（2026-12-08 维护者逐项点头，#36 已关）：step1 本地 verify 20/20（①A/B ②H ④F+FINDING ⑤D）+ step2 71 10 并发曲线（③）；①降级路径未触发（§5.4 第 4 条） | S（定版） | 已关闭 |
| 3 | **HTTP 为长期生产形态（2026-12-08 拍板）**：`__Host-dsh_sid`/`Secure` 不成立，平台会话与 DSH cookie 属性降级为常态；密码/session 内网明文**已接受**（外网受物理网关机限制、内网全放开）；未来启用 TLS 加固当天等价于换 origin | D（已接受） | §5.1 降级开关 + H-3 必做；§5.5 可选加固 |
| 4 | TLS 切换/换端口 = authority 变化：cookie 全失效、PWA 重装重登；上线窗口需公告 | S（机制）/D（流程） | §5.5、H-2 |
| 5 | rc.5 单 owner：任何有效 `dsh-auth-*` 都是 owner，插件管控**唯一**边界是前置 deny 模板一致性；模板漂移 = 即时漏洞 | S | §7.3 双份断言、D-7、C-4 |
| 6 | provisioner 集中持有全部实例 secret 与 Docker socket：等价于全平台 owner 能力；按最高敏感度保护（容器最小化、socket 不外挂、secret 不落日志） | D | §12.3；实施票评审 |
| 7 | 共享机资源争抢（big data/devplatform/MES 同机）：DSH 扩容可能被打爆或打爆别人 | S | §13.3 cgroup 限额必配；独立机已排除（2026-12-08 拍板） |
| 8 | 无硬配额：ext4 未开 project quota，`du` 软限只能事后告警，单用户可写满 `/data` | S | §8.4；硬配额升级已排除（不换 xfs/独立机，2026-12-08），维持 du 软限 |
| 9 | 容量基线降档 10–20：需求原文「并发 10–50」上半区不可达；**50 并发正式放弃（2026-12-08 维护者拍板：不加 RAM/不独立机）** | D（已接受） | 已关闭；§13.1 双轨基线定案 |
| 10 | DSH 升级风险：v2 全部接缝结论锁 rc.5；升级需重跑 S 级验证（cookie 格式、launch token、pluginManager 鉴权、workspaceFiles 绝对路径） | D | §13.4 |
| 11 | K_max≈8 与 RAM 预算 12 GiB 为**估算**（活跃 1.5 GiB/人）；idle 322 MiB 已实测定版，但**活跃峰值未测**，K_max 终值由生产 RAM 看门狗校准。口径衔接**已拍板（2026-12-08）：双轨**——验收 10–20 并发验证能力、生产 K_max≈8 预算闸管活跃数（§13.1） | U（已收窄：仅余活跃峰值/K_max 生产校准，不阻塞定稿） | 生产看门狗校准；§7.4/§13.1 |
| 12 | maintenance 盲区（**已接受**，#61 第 7 条）：压缩/维护期间对外 `status='idle'`，可能被睡；睡后唤醒即恢复，低风险；maintenance 期间是否有其它外部忙碌标志未核实 | D（已接受） | #61 定版；研究笔记 §2.5 |
| 13 | 唤醒无感恢复**端到端 UX 未实测**：源码链路 + 官方 e2e + #36 stop/start 探活（旧 cookie 仍 200）支持，但浏览器 ≤10s 自动恢复全流程未实证 | U | M2 验收 G-3；研究笔记 §2.5 |
| 14 | **主机层无防护（2026-12-08 维护者拍板接受）**：root 密码 SSH 对全内网、既有 5432 裸露、无 ufw；主机权限配置归 IT 管辖、v2 不动。DSH 安全完全依赖应用层授权——任何授权漏洞（管理 API 鉴权缺陷、deny 模板漂移、containment 绕过）直接暴露给全内网 | D（已接受） | §12.1；B/C 组授权验收为硬门禁；风险 5 模板一致性断言 |
| 15 | **无常规备份（2026-12-08 维护者拍板接受）**：`down -v`/盘坏 = Postgres + 全部实例卷数据永久丢失，无 RPO/RTO 承诺；唯一兜底 = 迁移一次性回滚副本（v1 卷只读 30 天） | D（已接受） | §13.4 运维红线；F-3 |

---

## 17. 证据与链接

### 17.1 票与决策

- 地图 [#22](https://github.com/Ar1-s/dsh_dev/issues/22)；本规格 [#28](https://github.com/Ar1-s/dsh_dev/issues/28)；拆分 [#27](https://github.com/Ar1-s/dsh_dev/issues/27)。
- 决策会（2026-12-07，14 问全拍板）：`docs/reviews/2026-12-07-v2-decision-agenda.zh.md`；收口产出：[#23](https://github.com/Ar1-s/dsh_dev/issues/23)、[#24](https://github.com/Ar1-s/dsh_dev/issues/24)、[#26](https://github.com/Ar1-s/dsh_dev/issues/26) 最后一条评论。
- 路线评审：`docs/reviews/2026-12-07-v2-plan-review.zh.md`；研究交接：`docs/handoff/2026-11-30-v2-multi-user.zh.md`。
- 生产前四问（F3）：[#35](https://github.com/Ar1-s/dsh_dev/issues/35)（2026-12-08 维护者拍板关闭，IT 不配合；原话与四问答案见其正文/评论）；风险验证：[#36](https://github.com/Ar1-s/dsh_dev/issues/36)（五项，2026-12-08 定版关票）。
- 动态活跃定版：[#61](https://github.com/Ar1-s/dsh_dev/issues/61)（2026-12-08 两轮 grilling，10 条全部拍板；v0.10 已吸收，复核人 Ar1-s）。

### 17.2 研究笔记（分支 + commit，一句话结论见 handoff §6 索引）

| 票 | 笔记 | commit |
|---|---|---|
| #25 拓扑 | `research/multi-user-isolation.md` | `19d28df` |
| #29 数据模型 | `research/multi-user-data-model.md` | `0f90479` |
| #30 网关原型 | branch `prototype/multi-user-gateway`（15/15 通过） | `75b0905` |
| #31 管理面文件 | `research/admin-workspace-file-access.md` | `7d235ca` |
| #32 TLS/PWA | `research/tls-pwa-intranet-ip.md` | `80dd41e` |
| #33 插件 fan-out | `research/plugin-policy-fanout.md` | `5f045d3` |
| #34 rc.5 接缝 | `research/dsh-rc5-seams.md` | `f6a8a8d` |
| #61 睡/醒信号 | `research/dsh-idle-wake-signals.md` | `9e49e76` |
| #36 生命周期原型 | branch `prototype/per-user-runtime`（verify 20/20；`runtime/measurements71/` 71 曲线） | `56c3889` |

### 17.3 v1 基线

`docs/specs/v1-intranet-server.md`（单用户；v2 继承其 Caddy 唯一入口、90 天 cookie 补丁、`:ro`/uid 1000 惯例、验收清单格式与 S/D/U 分级）。

### 17.4 证据等级说明

同 §0：S = 实测/源码核对；D = 设计取舍（含决策会与维护者拍板）；U = 待 M5 验收/生产校准关闭（#36 与 F3 均已关）。

---

## 18. 定稿条件（已全部满足，2026-12-08 升 v1.0）

1. ~~#36 五项验证数据回填~~ **已满足（2026-12-08）**：step1/step2 数据回填并经维护者逐项点头定版，#36 已关；双轨并发口径拍板（§13.1），K_max≈8 保留为生产估算、由看门狗运行时校准（风险 11 已收窄，不阻塞定稿）。任何验证失败触发对应章节修订（§5.4 降级路径未触发）。
2. ~~F3 三项 IT 答复回填~~ **已满足（2026-12-08）**：IT 无法配合，四问由维护者拍板（原话见 #35）——①内网全放开、主机权限配置不动（§12.1）②长期内网 HTTP、TLS 降可选加固（§1.2/§5.1/§5.5/H 组）③不加硬件、双轨基线定案、50 并发放弃（§13.1）④暂不备份、风险显式接受（§13.4）；新增风险 14/15 记录接受项。
3. ~~维护者复核本稿并确认 §16 十五条风险无异议~~ **已满足（2026-12-08）**：维护者复核后答复「没啥问题，先按这样吧」（原话录于 #28「维护者原话」区）；#28 关票，#27 按 §15 拆票。残留 U 级项（风险 11 活跃峰值/K_max 生产校准、风险 13 唤醒端到端 UX）不阻塞定稿，分别由生产看门狗与 M2 验收 G-3 关闭。
