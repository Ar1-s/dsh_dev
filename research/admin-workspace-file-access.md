# 管理员文件浏览与工作区隔离边界

- 票：#31「管理员文件浏览与工作区隔离边界」（map #22「DSH 内网服务器 v2：多用户空间隔离与管理员权限」）
- 版本基准：DSH 0.2.2-rc.5（官方 tag `dsh-v0.2.2-rc.5`）；Docker 28.3.3 / Docker Compose v2.39.2（本机 Linux 容器实测，见 §12）
- 分支：`research/admin-workspace-file-access`
- 结论适用范围：v2 多用户（100+ 账号、并发 10–50）、内网入口、Docker 单宿主；给边界、契约与推荐，不写实现。
- 方法：一手来源——DSH 上游源码/README（同 tag）、Docker 官方文档、Linux man-pages、本仓库 v1 规格与既有研究笔记；另做了一组本机 Docker 实验验证挂载/权限/符号链接行为。二手文章未用于结论。依赖未完成票才能定稿的项显式标 **needs-info**。

## TL;DR

1. **“对话不可视”必须由挂载拓扑保证，而不是靠代码评审**：管理员文件面是一个独立进程/容器，只挂“工作区卷”，**永不挂 `DSH_HOME`、永不持有 DSH owner cookie、永不代理 DSH 的会话 API**。这样即使文件服务有任意路径读漏洞，读到的也只是工作区文件，读不到会话日志、附件库、凭据。
2. **拓扑推荐“一个工作区根 + 每用户子目录”**（宿主目录 bind 或一个卷 + `volume-subpath`），而不是“每用户一个卷”。容器内路径固定为 `/data/workspace`；用户容器只挂自己的子目录；管理员容器挂整个工作区根。每用户独立卷不增加隔离强度（最终都是同一文件系统上的目录），却让 100+ 用户下的管理员挂载枚举、备份、配额、新用户上线全部变复杂。
3. **管理员的“读”和“写”是两种权限**。读（浏览/下载）是需求本身；写会把内容注入用户会话（例如放一个 `AGENTS.md`、改脚本、动 `.git/hooks`），等价于对用户会话的指令注入。建议默认只读，受控写只允许 `_admin-uploads/`、`_admin-trash/`、恢复等窄操作，逐次审计、不做静默覆盖。
4. **用户文件里的符号链接会逃出工作区子树**：本机实测，在一个同时挂“用户卷根”和“`/secret`”的容器里，`alice/evil -> /secret` 可以直接读到 secret；`:ro` 只阻止写、不阻止读。管理员服务打开文件必须用 `openat2(RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS)`（fd-relative，不做 `realpath` 后前缀判断）。
5. **UID 不能当隔离手段，只能用来“读得到”**：v1/DSH 容器统一 uid 1000，DSH 新建文件是 `0600`；本机实测 uid 1001 读 `0600` 得 EACCES，uid 1000 可读。所以管理员服务必须跑 uid/gid 1000 才能读用户文件；不要为它开 `DAC_OVERRIDE`，也不要启用 Docker daemon 级 `userns-remap`（全局、不可按容器只对一部分容器生效）。
6. **配额用文件系统 project quota**（xfs `prjquota` 或 ext4 `project` + `prjquota`），按用户目录一个 project id，内核强制、O(1) 记账、100+ 用户可运维；`du` 只能做报表和备份估算，不能当配额（O(n) 扫描、无强制、有竞态）。overlay2 没有 per-container `size` 选项，容器可写层不能当配额。
7. **审计默认“仅元数据”**：时间、actor（管理员账号）、目标用户、相对路径、动作、结果、字节数、IP/UA、request id；不记录文件内容、不抽样、不做全文索引。读和拒绝都记；内容操作在审计写失败时 fail-closed。
8. 本票需要产品/下游票拍板的点：管理员是否有写权（#23）、管理员身份与 RBAC 模型（#28）、DSH 是否有“导出对话到工作区”与 workspace 内是否会出现 DSH 自身目录（#34）、宿主文件系统类型与 Docker data-root 布局（部署票）。详见 §11。

## 1. 范围与证据口径

本票回答五组问题：

1. 共享卷 + 每用户子目录 vs 每用户独立卷；容器只挂自己的子目录；管理员服务只读/读写挂载。
2. 路径穿越、符号链接、竞态、UID/GID 权限、只读挂载、下载/上传限制。
3. 审计：谁在何时看了/改了哪个文件；是否支持仅元数据模式。
4. 对话数据位置（`DSH_HOME` vs workspace）；用户把对话导出到 workspace 时管理员可见的边界与告知。
5. 配额：`du` 软配额 vs 文件系统 project quota 在 100+ 用户下的可运维性。

**不在本票范围**：管理员查看/搜索对话正文、impersonation 进入用户会话（map #22 明确 out of scope）；管理员 UI 形态（#23）；账号数据模型（#28）；DSH 0.2.2-rc.5 的认证/插件注入点（#34，并行中）。

证据分三类，正文逐条给链接：

- **DSH 上游一手**：`dsh-v0.2.2-rc.5` tag 下的 `docs/subsystems/*`、`packages/*/README.md`、源码；本机既有笔记 `research/dsh-file-model.md`（票 #8，分支 `research/dsh-file-model`）已把这些事实核对到行号。
- **系统一手**：Docker 官方文档、compose-spec 官方 schema、Linux man-pages。
- **本机实测**：Docker 28.3.3 + Compose v2.39.2，Linux 容器（宿主 Windows/Docker Desktop）。能在容器里验证的挂载、权限、符号链接行为都验证了；宿主文件系统配额（xfs/ext4）在本机无法验证，标为部署前置验证项。

## 2. 结论：管理员能看什么、不能看什么

| 资产 | 存放位置 | 管理员文件面可见？ | 边界/机制 |
| --- | --- | --- | --- |
| 用户工作区文件 | 工作区根下的 `<user-id>/` | **可见**（浏览、stat、下载；写按 §5 策略） | 本票设计的唯一可挂载对象 |
| 会话日志/transcript | `<DSH_HOME>/sessions/...`（`<root>/--<cwd>--/<session-id>/session.vN.jsonl.zstd`） | **不可见** | 不挂 `DSH_HOME`；不代理 DSH 会话 API |
| 对话里上传的附件 | `<DSH_HOME>/attachments/v1` | **不可见**（除非被复制/写进工作区） | 附件库与工作区是两套存储 |
| 凭据、profiles、storages、DSH 日志 | `<DSH_HOME>` 下 | **不可见** | 同上 |
| 管理员文件审计日志 | 宿主独立审计目录（不在工作区卷） | 仅审计员，且经独立接口 | §7 |
| 其他用户的工作区 | 工作区根下其他 `<user-id>/` | 管理员**可见**（这就是需求） | 用户容器因 `volume-subpath`/bind 看不到 |
| 用户主动导出到工作区的对话 | 工作区里的普通文件 | **可见**（此时它已是用户文件） | 告知义务；见 §6 |

三个结构性问题决定了上表：

1. **DSH 的会话数据不在 workspace**。workspace 只是“目录注册表 + 不可变 `SessionHeader.cwd`”，会话日志按 cwd 规范化后的路径存在 `DSH_HOME` 下；附件复制进 `<DSH_HOME>/attachments/v1`，不会出现在工作区（[workspace.md](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/subsystems/workspace.md)、[session-persistence-jsonl README](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/session/session-persistence-jsonl/README.md)、[attachment-local store.ts](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/attachment/attachment-local/src/store.ts)；行号见票 #8 笔记 [L13/L43/L138](https://github.com/Ar1-s/dsh_dev/blob/research/dsh-file-model/research/dsh-file-model.md)）。
2. **DSH 的 Web 文件树是 owner 自己的树，不是跨用户管理面**：文件树根是 session header cwd，`list` 是 workspace-scoped，但 `read/readBytes/stat` 允许工作区外路径；agent 侧 `read` 更是宿主级、读无围栏（[workspace-files README:41](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/api/workspace-files/README.md#L41)、[fs-local README:97](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/fs/fs-local/README.md#L97)、[fs-sandbox README:30](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/fs/fs-sandbox/README.md#L30)）。**所以管理员文件面不能实现成“某个用户 DSH 容器里的插件”**：那个容器里同时有工作区和 `DSH_HOME`，任何路径 bug 都会把会话数据带出来。
3. **v1 的边界是单用户的**：规格明确写“单用户 + 内网 + 最小挂载是 v1 的安全边界；不承诺对抗拿到容器或宿主权限的攻击者”（[v1-intranet-server.md:221](../docs/specs/v1-intranet-server.md)），并且接受 DSH `read` 的 `read-any`、不做 workspace 白名单（[:1130](../docs/specs/v1-intranet-server.md)）。v2 的多用户边界必须由外部拓扑补齐，不能指望 DSH 自身。

## 3. 拓扑：共享根 + 每用户子目录 vs 每用户独立卷

### 3.1 推荐形态（方案 A：共享工作区根 + 子目录）

```
/srv/dsh/workspaces/                 # 专用 xfs（ftype=1, prjquota），单一挂载点
├── <user-id-1>/                     # 一个用户一个子目录；目录名用不可变 id，不用用户名
├── <user-id-2>/
└── ...

用户容器：/srv/dsh/workspaces/<user-id>  ->  /data/workspace   （只挂自己这一棵）
管理员读容器：/srv/dsh/workspaces        ->  /admin/workspaces:ro
管理员写容器：/srv/dsh/workspaces        ->  /admin/workspaces:rw （只在写操作时启用，见 §5）
```

关键约束：

- **容器内路径固定**：所有用户容器都把工作区挂在同一个容器内路径 `/data/workspace`。`SessionHeader.cwd` 在会话创建时写死、不可变；容器重建后路径变化会让旧会话掉出 workspace 分组（票 #8 笔记 L43）。不要用 `/data/workspaces/<user-id>` 这种带用户名的容器内路径，否则用户改名/迁移时历史会话全部失配。
- **目录名用不可变 id**：`<user-id>` 建议是 Postgres 账号表的稳定 id（UUID 或自增数字），不是用户名。用户名可改，路径不可改；且目录名可以严格限制为 `[a-z0-9-]{1,64}`，从源头消灭路径注入。
- **用户容器只挂自己子目录**。要么 bind 用户子目录，要么 `--mount type=volume,src=<工作区卷>,dst=/data/workspace,volume-subpath=<user-id>`。Docker 文档明确要求 `volume-subpath` 指向的子目录**必须在挂载前已存在**，否则挂载失败（[volumes 文档](https://docs.docker.com/engine/storage/volumes/)；本机实测报错见 §12）。
- **管理员容器挂整个根**。这是“管理员能管理所有用户文件”的唯一实现方式；它同时是最大的单点，所以必须与 `DSH_HOME`、docker socket、宿主目录彻底隔离（§4）。
- **新用户上线**：`mkdir /srv/dsh/workspaces/<id>`、`chown 1000:1000`、给目录分配 project id 和配额（§8），然后才能启动该用户容器。顺序错了容器起不来（subpath 不存在）或用户写不进去（目录 root:root 0755，本机实测 uid 1000 写入 EACCES）。
- **删用户**：先停容器，再把目录 rename 到 `_trash/<id>-<timestamp>`（保留 N 天）而不是直接 `rm -rf`；释放 project id 前确认 trash 也清了。

### 3.2 为什么不是“每用户独立卷”（方案 B）

| 维度 | A：共享根 + 子目录 | B：每用户独立卷 |
| --- | --- | --- |
| 用户间隔离强度 | 相同（mount namespace 决定可见性） | 相同（同一宿主文件系统上的不同目录） |
| 用户容器挂载 | 一个 subpath/bind | 一个卷根 |
| 管理员容器挂载数 | **1** | **N（100+）** |
| 新增用户 | `mkdir` + `chown` + project id | `docker volume create`；管理员容器要新增挂载并重建 |
| 备份/恢复 | 备份一个根，按子目录选 | 枚举 100+ 卷，逐个备份 |
| 配额 | 每个子目录一个 project id | 每个卷目录一个 project id（等价） |
| 删除用户 | rename 到 trash，可控 | `docker volume rm`，需先确认无容器在用 |
| 卷驱动/Compose 复杂度 | 低 | Compose 静态配置无法动态加挂载；要么重建管理员容器，要么去 bind `/var/lib/docker/volumes`（更糟） |
| 爆炸半径 | 管理员服务可及全部用户（需求如此） | 完全相同（管理员也挂全部） |

**结论：B 没有带来任何额外的隔离或配额能力，只是把“一个目录树”拆成 100+ 个 Docker 对象。** 唯一勉强算优点的是“用户删除时卷级清理语义清楚”，但 `_trash/` + rename 也能做到。选 A。

> 挂载方式（bind 还是 Docker volume）可以再分：本票倾向**宿主目录 bind**（路径显式，配额/备份/审计都在 `/srv/dsh/workspaces`，不依赖 Docker 内部 `_data` 路径）；如果团队要沿用 v1 的 named volume 形状，则用“一个卷 + `volume-subpath`”，此时配额要落在 `/var/lib/docker/volumes/<卷名>/_data/<user-id>`（本机实测该路径存在）。两种都能满足“只挂自己子目录”，差别只在运维路径。见 §8 的前置条件。

### 3.3 “容器只挂自己子目录”不是可选项

- Docker 的 subpath 语义就是“只共享卷的特定部分”：文档示例中两个容器各挂 `app1`/`app2`，结论是“containers can't access the other container's logs”（[volumes 文档](https://docs.docker.com/engine/storage/volumes/)）。
- 本机实测：`alice` 容器用 `volume-subpath=alice` 挂载后，`ls /w` 只有 `a.txt/evil/upbob`，`test ! -e /w/bob` 通过；她创建的相对符号链接 `upbob -> ../bob` 在她自己的命名空间里解析成 `/bob`（不存在），而不是卷里的 `bob/`。**隔离来自挂载命名空间，不来自路径字符串**。
- 绝不能把工作区根的父目录、`/var/lib/docker`、宿主 home 或 `DSH_HOME` 挂进用户容器。v1 已经规定只挂两个卷、不挂 docker socket 与宿主 home（[v1-intranet-server.md:219](../docs/specs/v1-intranet-server.md)），v2 延续。

## 4. 管理员服务的形态与挂载

### 4.1 独立容器，而不是 DSH 插件

```
Caddy（内网入口，只放行 /api/admin/* 与用户路由）
  ├── /api/admin/files/*  ->  dsh-admin-files（新服务）
  └── 用户路由             ->  每用户 DSH 容器
```

`dsh-admin-files` 的建议配置（沿用 v1 的容器硬化基线，[v1-intranet-server.md:158-175](../docs/specs/v1-intranet-server.md)）：

| 项 | 值 | 理由 |
| --- | --- | --- |
| 用户 | `1000:1000`（非 root） | 能读 DSH 新建的 `0600` 文件（§5.4）；不给 `DAC_OVERRIDE` |
| rootfs | `read_only: true` + `/tmp` tmpfs | 与 v1 一致 |
| capabilities | `cap_drop: [ALL]` | 文件服务不需要任何 cap |
| 安全选项 | `no-new-privileges:true` | 防 setuid 提权 |
| 挂载 | 只有工作区根；读服务 `:ro`，写服务 `:rw` | 不挂 `DSH_HOME`、docker socket、宿主目录 |
| 网络 | 仅内部网络；无出网 | 即使被攻破也不能外传/横向 |
| 身份 | 独立管理员会话（Postgres 账号 / RBAC），不复用 DSH owner cookie | 管理员与用户身份分离；见 #28 |
| 路由 | 精确路由，只暴露 `/api/admin/files/*` 与 `/api/admin/audit/*` | 不代理 DSH 任意 API |

**为什么不能是 DSH 插件**：插件跑在某个用户容器里，该容器同时挂着那个用户的 `DSH_HOME` 和工作区；即使插件只声明读工作区，DSH 的 `read`/`readBytes` 本来就允许工作区外路径（[workspace-files README:41](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/api/workspace-files/README.md#L41)），一个参数 bug 就能读到该用户的会话和附件。更根本的是，插件进程无法跨用户看别人的子目录（容器只挂自己那棵），所以“插件形态”在功能上也不成立。

**为什么不能用 `docker exec` / `docker cp` 当管理通道**：那需要把 docker socket 或宿主 root 交给管理员服务，等于把整个宿主机（包括所有 `DSH_HOME` 卷）交出去；而且 `exec` 进去还能直接读会话，审计也无法覆盖。明确禁止，写进运维 runbook。

### 4.2 读/写拆成两个容器（或两个 API scope）

同一镜像、两个 Compose service：

- `admin-files-ro`：`/admin/workspaces:ro`，只提供 `list/stat/content preview/download/archive`；内核级只读，代码 bug 也写不进去。**默认常开。**
- `admin-files-rw`：`/admin/workspaces:rw`，只提供写操作（上传到 `_admin-uploads/`、移入/移出 `_admin-trash/`、恢复）；只在需要时启用，独立鉴权 scope + 逐次确认。**默认关闭或按需开启。**

如果产品最终决定“管理员只读”，那 `admin-files-rw` 根本不用部署——这是最省事也最安全的形态。写权是否必要由 #23 拍板（见 §11）。在单容器里同时挂 ro/rw 两个路径也“能用”，但读路径失去内核级只读这层防御，不推荐作为默认。

### 4.3 认证与授权

- 复用 v1 的“两层”思路（DSH owner session + 独立管理员 token，见 [plugin-admin README](https://github.com/Ar1-s/dsh_dev/blob/main/plugins/dsh-plugin-admin/README.md)）在这里**不成立**：文件服务不在 DSH 进程内，而且 v2 的用户不是 owner。它需要自己的管理员登录态：Postgres 账号 + 角色（`admin.files.read`、`admin.files.write`、`auditor`），会话 cookie 只作用于 `/api/admin/*`，TTL 短、支持撤销。
- **一个共享 `X-Admin-Token` 不够**：审计里只能记 `sha256(token)` 前 16 位（plugin-admin 的做法），无法回答“哪个管理员看了哪个文件”。必须 per-admin 身份；token 只可作为机器账号的补充，不能替代人。
- 破坏性/批量操作（删除、恢复、批量下载、整目录打包）建议 step-up 再认证（重新输密码或 TOTP），并在审计里标记 `stepUp: true`。批量下载是最高风险的 exfil 路径：一次点击可以把一个用户的工作区全部带走。
- 文件名搜索只做“文件名/路径”维度；**不做全库全文搜索**。全文搜索等于让管理员批量读所有用户文件，且会把内容索引再落一份盘，隐私/审计成本都不划算。

## 5. 路径安全：穿越、符号链接、竞态、权限、只读、上传下载

### 5.1 打开文件：fd-relative + openat2

```c
dirfd = open("/admin/workspaces/<user-id>", O_PATH|O_DIRECTORY|O_NOFOLLOW);
fd = openat2(dirfd, client_path, O_RDONLY|O_NOFOLLOW,
             { .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS });
```

- `RESOLVE_BENEATH`：路径任何分量逃出 `dirfd` 子树就失败（绝对路径、`..` 越界都拒绝）；`RESOLVE_NO_SYMLINKS`：禁止路径上任何符号链接，且隐含 `RESOLVE_NO_MAGICLINKS`；`RESOLVE_NO_XDEV` 可选，进一步禁止跨挂载（管理员容器里只有一个工作区挂载时是廉价保险）。越界错误是 `EXDEV`，竞态下不保证 `EAGAIN`（[openat2(2)](https://man7.org/linux/man-pages/man2/openat2.2.html)）。
- **不要 `realpath()` 再判断前缀**：检查和使用之间用户（在其容器里）可以换掉目录/符号链接，形成 TOCTOU；`realpath` 跟随后得到的是“当时”的目标。`O_NOFOLLOW` 只影响最后一个分量，不能替代 `RESOLVE_*`（[openat2(2)](https://man7.org/linux/man-pages/man2/openat2.2.html)）。
- 所有后续操作都用 `fd`：`fstat` 校验 `S_ISREG`（目录单独走 `openat2(O_DIRECTORY)` + `fdopendir`），下载从 `fd` 流式读；不要在打开后再用路径 `stat`。
- 目录列表：`fdopendir` + `readdir`，每个条目 `statx(..., AT_SYMLINK_NOFOLLOW)`；条目数上限（建议 2000，与 DSH 的 `list` 截断一致，[workspace-files README:74](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/api/workspace-files/README.md#L74)），超出返回 `truncated: true`。
- **符号链接在 UI 上显示为链接条目**（target 字符串作元数据），不提供下载/跟随；要“跟随”就说明产品不需要，直接拒绝更安全。若未来要支持，也必须 `openat2(RESOLVE_BENEATH)` 解析后再校验仍在同一用户根，且仍不跨挂载。

### 5.2 路径字符串的输入校验（在 openat2 之前）

- URL decode **一次**；拒绝含 NUL、空分量、`.`/`..` 分量、前导 `/`；路径按 `/` 分段后用白名单字符集重新拼（拒绝控制字符 0x00–0x1F、`\` 是否允许取决于是否只跑 Linux；如果 API 同时服务 Windows 开发环境，按字节拒绝更稳）。
- 长度上限：整路径 ≤ 4096 字节、分量 ≤ 255 字节、深度 ≤ 64；非 UTF-8 文件名用 base64url 名称模式显式传递，不做“猜测”。
- 返回给前端的所有名字做 JSON 转义 + 控制字符可见化（`\u001b` 之类），**防日志注入和 UI 欺骗**（文件名可以含换行、ANSI、bidi 控制符；审计日志是 JSONL，必须保证一条记录一行）。
- 目录名/文件名可以含中文、空格、emoji：保持原样，但下载头用 RFC 5987 `filename*=UTF-8''...`。

### 5.3 竞态

- 用户容器和 admin 容器同时写同一个文件是常态（DSH agent 在写、用户在上传、管理员在下载）。策略是**不承诺一致快照**：打开 fd 后按 `fstat` 的 size 读，边读边 EOF；内容可能被并发改写，下载结果可能是“某个中间版本”。UI 展示 ETag（`size-mtime-ino` 或内容哈希，后者成本高，默认用前者），写入用 `If-Match` 防覆盖。
- 删除/重命名竞态：返回 `404/409`，不要重试到“可能误伤别的文件”的路径。
- 上传：在目标目录内（或同文件系统的 `_admin-tmp/`）`O_CREAT|O_EXCL` 建随机名临时文件 → 写入 → `fsync` → `rename` 到最终名；**不覆盖已有文件**，除非请求带 `If-Match` 且匹配。覆盖用户文件是高风险操作，单独 API、单独审计、默认关闭。
- 不靠文件锁：跨容器/跨进程的 `flock` 不可靠，且 DSH 侧不会配合。

### 5.4 UID/GID 与权限：能读到，不等于能隔离

- DSH 的 `fs-local` 原子写把新文件落成 `0600`（[fs-local README:76](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/fs/fs-local/README.md#L76)、[fsio.ts:638](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/fs/fs-local/src/fsio.ts#L638)）。本机实测：同一卷里 uid 1000 创建的 `0600` 文件，uid 1001 读取 EACCES，uid 1000 可读。
- 因此管理员服务**必须**以 uid/gid 1000 运行（与用户容器一致），否则要么读不到大量用户文件，要么得给 `DAC_OVERRIDE`（等于让它能读任何挂载进来的东西，`DSH_HOME` 一旦误挂就全泄）。选前者。
- 反过来说，**uid 相同意味着 UID 不提供任何隔离**：所有用户容器、管理员服务在宿主上都是 uid 1000。隔离 100% 由 mount namespace + API 授权提供。不要因为“反正是同一个 uid”就放松挂载约束。
- 不要启用 Docker daemon 级 `userns-remap`：它是全局映射（`/etc/subuid`、`/etc/subgid`），`--userns=host` 只能对单容器关闭，且与 host PID/NET、privileged、外部 volume 驱动不兼容（[userns-remap 文档](https://docs.docker.com/engine/security/userns-remap/)）。它既不能给“每个用户不同 UID”，又会把卷的宿主属主变成高位 UID，破坏现有的 uid 1000 约定和 host 侧配额/备份脚本。
- 宿主加固：`fs.protected_hardlinks=1`、`fs.protected_symlinks=1`（很多发行版默认 0）。前者阻止在世界可写目录里对不属于自己的文件建硬链接，后者阻止在 sticky world-writable 目录里跟随不属于自己的符号链接（[proc_sys_fs(5)](https://man7.org/linux/man-pages/man5/proc_sys_fs.5.html)）。工作区不是世界可写目录，但这是廉价保险。
- 管理员写入的文件必须 `chown 1000:1000`、mode `0600`（或 `0644`），去掉 setuid/setgid 位；拒绝创建 FIFO/device/socket。否则用户容器里的 DSH 可能读不到/改不了管理员放进去的文件。

### 5.5 只读挂载的真实语义

- Docker 的 `:ro` 是**挂载级**的写保护：同一个卷可以对读容器 `:ro`、对写容器 `:rw`（[volumes 文档](https://docs.docker.com/engine/storage/volumes/)）。本机实测 `volume-subpath=alice,ro` 下 `touch` 报 `Read-only file system`。
- `:ro` **不阻止读**，也不阻止通过符号链接读到同一容器里**另一个挂载**的内容（§12 实验 4）。所以“读容器只挂工作区、且只挂 `:ro`”这两条必须同时成立；只做后者不够。
- 递归只读是“best-effort”：内核 5.12 之前，只读 bind 的子挂载仍是 rw；5.12+ 才保证（[bind mounts 文档](https://docs.docker.com/engine/storage/bind-mounts/)）。工作区卷里不要有子挂载；如果有，升级内核或显式 `bind-recursive=readonly`。
- 别用 `:z`/`:Z` 给共享工作区卷打 SELinux 标签：`z` 会递归重打整棵树的标签，影响所有用户；标签应在宿主上一次性设定（[bind mounts 文档](https://docs.docker.com/engine/storage/bind-mounts/)）。
- 容器 `read_only: true` 只读的是 rootfs，不是卷；两者别混。v1 的 `read_only: true` 不能替代工作区卷的 `:ro`。

### 5.6 下载/上传限制

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 单文件下载 | 流式，无固定上限（建议 10 GiB 可配） | `Range` 支持、边读边发、不整文件进内存；断连即停 |
| 文本预览 | ≤ 2 MiB / ≤ 5000 行 | 与 DSH Web 预览上限对齐（[workspace-files README:74](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/api/workspace-files/README.md#L74)） |
| 图片预览 | 不服务端解码；直接以 `image/png`、`image/jpeg`、`image/webp`、`image/gif` 返回 | 若必须解码，套 DSH 的 50 MiB/64MP 上限；SVG 强制 `attachment`（可执行脚本） |
| 目录打包 | ≤ 10 GiB / ≤ 50000 条目，默认关闭 | 流式 tar/zip；不跟随符号链接；条目名做路径净化（防 zip-slip） |
| 单文件上传 | ≤ 1 GiB（可配） | `Content-Length` + 流式字节计数双重限制；分块上传不在此版 |
| 请求体 | ≤ 2 GiB | 提前 413，不落盘 |
| 并发 | 每管理员 8 个流 / 每 IP 16 个 | 防把管理面当带宽放大器 |
| 覆盖已有文件 | 默认拒绝 | 需要 `If-Match` + 显式确认 |
| 归档解压 | **不做** | 服务端解压 = zip bomb/路径穿越/格式解析 CVE 的入口；管理员上传的文件原样落地 |

- 下载响应头：`Content-Disposition: attachment`（除明确的内联图片）、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`；不要给用户文件加 `Content-Security-Policy: sandbox` 以外的“可执行”上下文。管理面本身是独立 origin 更稳，避免和工作区的 HTML/SVG 同源。
- 上传响应：不做杀毒/内容扫描（内网、无引擎）；用 magic 嗅探只做展示分类，不据此执行/渲染。

## 6. 对话边界与“导出到工作区”

### 6.1 结构性保证

“管理员不看对话”不是一条权限判断，而是三条拓扑约束的交集：

1. 管理员文件容器**不挂** `DSH_HOME`（会话、附件、凭据、日志都在里面；v1 的 `dsh-home` 卷就是这么定义的，[v1-intranet-server.md:103-170](../docs/specs/v1-intranet-server.md)）。
2. 管理员文件容器**没有** DSH owner cookie / 用户会话令牌，也没有到用户 DSH 容器 `/api` 的网络路由。它只能回答文件字节，不能替管理员发会话请求。
3. 管理面 UI/控制台（如果存在）**不把工作区卷挂进自己**；它只调文件服务的 API。否则控制台进程一旦被攻破，工作区 + 会话就在同一个进程里。

只要这三条成立，即使文件服务有任意文件读 bug，能读到的最多是一个用户的工作区；这正好是产品要求的边界。**验证方式是运维断言，不是代码 review**：启动时/CI 里断言“admin-files 容器的 mounts 恰好是工作区根（ro 或 rw）+ /tmp”，并检查 `/proc/self/mountinfo`；任何 DSH_HOME 出现即拒绝启动。

### 6.2 残余边界：用户主动导出

- 用户可以把对话内容复制/保存/导出成工作区里的文件（写脚本、存 markdown、agent 把 transcript 写进 cwd 等）。**一旦落进工作区，它就是普通文件，管理员可见**——这是文件系统的语义，不是权限漏洞。
- 当前仓库内没有“DSH 原生导出会话到工作区”的功能文档或代码证据（`grep 导出|export` 只命中证书/token 等无关项）；DSH 0.2.2-rc.5 是否提供“导出/下载会话”按钮、导出目标是浏览器下载还是工作区，需要 #34 核实（**needs-info**）。
- 若 DSH 有导出功能：默认落点应是浏览器下载目录，**不要**默认写 workspace；如果用户显式选择 workspace，导出动作前给出“此内容将对管理员可见”的提示，并在文件旁标注来源（例如 `_exports/` 子目录）。
- 告知义务（产品要求，不是可选装饰）：工作区页面固定提示——“管理员可查看/管理本工作区文件；对话内容保存在服务器 `DSH_HOME`，不会展示给管理员，除非你把它复制/导出到工作区。”首次登录 + 每次进入管理员可管理的 workspace 时展示一次即可，不要每页弹。
- 附件的不对称也要说清楚：用户在对话里上传的图片/文件在 `attachments/v1`，管理员**看不到**；只有 agent 把附件复制进工作区（或用户自己保存）后，才进入管理员可见范围（[dsh-file-model.md L13/L79](https://github.com/Ar1-s/dsh_dev/blob/research/dsh-file-model/research/dsh-file-model.md)）。

### 6.3 审计能不能读内容？

不能。审计是“谁在何时对哪个路径做了什么”，不是“文件里写了什么”。管理员如果下载了文件，字节已经离开服务，审计只能证明“发生过一次下载、多少字节”。**任何承诺“管理员看过但没带走”的审计都是假的**；产品文案不要这么写。

## 7. 审计

### 7.1 记录什么

| 字段 | 示例 | 说明 |
| --- | --- | --- |
| `time` | `2026-11-30T06:20:00.123Z` | 写记录时刻（UTC，ISO 8601） |
| `requestId` | `0192f...` | 关联同一请求的所有事件 |
| `actor` | `admin:u-123` / `admin:service-backup` | **per-admin 身份**，不是共享 token 的哈希 |
| `actorIp` / `userAgent` | `10.0.0.8` / `curl/8` | 来源 |
| `action` | `files.list` `files.stat` `files.read` `files.download` `files.archive` `files.upload` `files.mkdir` `files.move` `files.delete` `files.restore` `files.chmod` | 读与写同表 |
| `targetUser` | `u-456` | 目标用户 id（不是用户名） |
| `path` | `inbox/2026/11/26/a.pdf` | **用户根相对路径**，不含宿主前缀；JSON 转义 |
| `result` | `accepted` / `denied` / `error` | 拒绝也记 |
| `errno`/`reason` | `EXDEV` / `no-symlink` / `quota` | 便于排障与告警 |
| `size` / `bytesServed` | `12345` / `8192` | 文件大小与实际发送字节（Range 时两者不同） |
| `mode` | `metadata` / `content` | 仅元数据模式；见下 |
| `sha256` | 可选，默认不记 | 记录它需要完整读一遍文件，属“内容级”审计，默认关闭 |
| `stepUp` | `true` | 破坏性/批量操作 |

- **仅元数据模式（默认）**：只记路径、大小、mtime、动作、结果、字节数、actor/IP；不记文件内容、不抽样片段、不做全文索引、不存预览缓存。`mode=content` 仅用于合规要求“记录文件哈希”的部署，且必须明确告知用户。
- **读也记**：`list`/`stat` 是可见性，`read`/`download` 是内容外带；三者都记。拒绝（越界、无权限、配额、路径非法）也记，但做速率限制：每 actor/IP 每分钟前 N 条逐条记，之后只加计数器，防日志洪水（与 plugin-admin “拒绝不记”相反，理由：文件面的拒绝探测本身是安全信号）。
- **批量/打包单列**：`files.archive` 记录条目数与总字节；批量下载按“一个 archive 事件 + 每个条目一条 metadata”，避免日志爆炸又保留可追溯性。

### 7.2 存哪、怎么防篡改

- 存储：宿主独立目录（例如 `/var/log/dsh/admin-files/`），**不在工作区卷**（用户不能读/改），也不在 `DSH_HOME`（文件服务不该挂它）。目录 `0700`、文件 `0600`、属主运行服务的 uid 1000；一日一文件，UTC 切分（沿用 [plugin-admin 审计](https://github.com/Ar1-s/dsh_dev/blob/main/plugins/dsh-plugin-admin/README.md) 的形状，便于同一套采集）。
- 追加写：`O_APPEND`，一行一个 JSON 对象；可用 `prevHash` 形成日级哈希链（防事后删改），同时镜像到 journald/远端 syslog（防本地盘被删）。
- 写失败策略：内容操作（`read/download/upload/delete/restore`）**fail-closed**——审计写不进去就拒绝；列表类可以 fail-open 但必须打 alert 并计数。理由：无审计的内容访问等于没有边界；列表失败不影响安全。
- 保留期：默认 180 天（读）/365 天（写与删除），由 #28 的合规口径定（**needs-info**）。审计本身要能查询（按 actor/user/time/action/path），查询也要审计（audit-of-audit），且只有 `auditor` 角色能查。

### 7.3 审计覆盖不到的地方（必须写进 runbook）

- 宿主 root / `docker exec` / 直接读 `/srv/dsh/workspaces`：**绕过 API 就没有应用审计**。运维规则：生产环境不直接用 shell 翻用户工作区；必须走管理 API；紧急情况用宿主 `auditd`/`sudo` 日志兜底。
- `fanotify` 可以作为独立的第二层监控（挂载点级、`FAN_OPEN_PERM`/`FAN_ACCESS_PERM`），但它有明确限制：不递归目录、不报告 `mmap` 访问、网络文件系统远端事件不报、队列会溢出、permission 事件需要 `CAP_SYS_ADMIN`（[fanotify(7)](https://man7.org/linux/man-pages/man7/fanotify.7.html)）。它适合“检测”，不能当“权威审计”。
- `auditd` 的路径 watch 在 rename/硬链接下不可靠，按 mount/inode 监控更稳；这也是“应用层审计为主、OS 审计为辅”的原因。
- 管理员把文件下载到本地后再转发，任何服务端审计都无法追踪。审计的承诺边界要写清楚。

## 8. 配额与容量（100+ 用户）

### 8.1 三种做法的可运维性

| 做法 | 是否强制 | 成本 | 100+ 用户 | 结论 |
| --- | --- | --- | --- | --- |
| `du` 定时扫描 + 超限告警/脚本删除 | **否**（只能事后） | 全量 `stat` 遍历，O(文件数)，I/O 抖动；并发写时数字不准 | 每天扫 100+ 用户、每人可能几十万文件，不可接受 | 只做报表/备份估算，**不当配额** |
| overlay2 容器可写层大小 | — | overlay2 文档没有 per-container `size` 选项 | 不可用 | 排除（[overlayfs 驱动文档](https://docs.docker.com/engine/storage/drivers/overlayfs-driver/)） |
| 文件系统 project quota | **是**（内核记账） | 需 fs 特性 + 挂载选项 + 每目录 project id | 100–1000 个 project id 是常规量级；`report` O(1) 查询 | **推荐** |

### 8.2 推荐：xfs `prjquota` + 每用户 project id

- 工作区根放在专用 xfs（`ftype=1`，overlay2 也要求它）、以 `prjquota` 挂载；每个 `<user-id>/` 目录 `project -s -p <path> <id>` 打标，新文件自动继承 project id；`limit -p bsoft=/bhard=/isoft=/ihard=` 设块与 inode 软/硬限；软限超时后按硬限执行；XFS 配额是 journaled 元数据，首次挂载自动 quotacheck，不需要 `quotacheck` 扫描（[xfs_quota(8)](https://man7.org/linux/man-pages/man8/xfs_quota.8.html)）。
- ext4 也可以：文件系统需 `project` 特性、挂载加 `prjquota`；用 `setquota -P`/`repquota -P` 管理（[ext4(5)](https://man7.org/linux/man-pages/man5/ext4.5.html)、[setquota(8)](https://man7.org/linux/man-pages/man8/setquota.8.html)）。但很多发行版的根文件系统在 mkfs 时没开 `project` 特性，改特性/重挂载需要停机；如果宿主根是 ext4 且未开，xfs 专用盘更省事。
- **硬链接跨 project id 会失败**（XFS：只有同一 project id 才允许硬链接，[xfs_quota(8)](https://man7.org/linux/man-pages/man8/xfs_quota.8.html)）。这是好事：用户不能把别的用户目录里的文件硬链接进自己配额；副作用是用户自己跨目录硬链接受限，需在产品说明里写一句。
- XFS 会预留最大可能空间，可能出现“未到 soft limit 就先 EDQUOT”的行为（[xfs_quota(8)](https://man7.org/linux/man-pages/man8/xfs_quota.8.html)）；上线前用真实文件大小分布验证，别把 soft 设得刚好等于期望值。
- 配额项要**同时**设 block 和 inode：100+ 用户里“很多小文件”先把 inode 打满比块打满更常见。
- 管理面与用户面的配额检查：用户容器里 `statfs` 看到的是宿主文件系统大小，不是配额（用户会困惑 `df` 显示还有空间但写失败）；DSH 的写入失败最终表现为 `EDQUOT`/`ENOSPC`，管理 API 把它映射成明确的 `507`/`413` + “配额已满”，并在登录页/工作区页显示“已用 X / 限额 Y”（从 quota 报表读，不让用户自己 `du`）。

### 8.3 上线与运维

- 前置条件（部署票必须满足）：宿主的**工作区文件系统**支持 project quota；如果工作区是 Docker named volume，则 `/var/lib/docker` 所在文件系统要支持（或者把 data-root 指到专用 xfs）；这需要一次停机/迁移。**这是本票唯一的硬部署前置**。
- Provisioning 顺序：建目录 → chown 1000:1000 → `project -s -p` → `limit` → 记录到账号表（user-id ↔ project-id 一对一）→ 启动容器。回滚顺序反过来；删除用户时先停容器，再迁 trash，最后清 project id。
- 监控：`xfs_quota -x -c 'report -h -p'` 或 `repquota -P` 定时采集，80/90/100% 分级告警；块与 inode 分开；容量趋势按用户聚合。
- 备份：在文件系统/卷层做（快照或 tar），不要逐用户 `du`/`tar` 全量扫；恢复单个文件是**写操作**，走管理面 API + 审计；恢复会把已删除内容复活，必须二次确认。
- 管理 API 也要有独立的上传上限（§5.6），不能只靠配额：配额是最后一道，不是第一道。

## 9. 威胁模型

### 9.1 资产、参与者、信任边界

```
[内网用户浏览器] --HTTPS--> [Caddy] --/api/admin/*--> [dsh-admin-files] --mount--> [工作区根]
                                |                        (uid 1000, no DSH_HOME)
                                +--用户路由--> [用户 DSH 容器] --mount--> [自己的工作区子目录]
                                                   |
                                                   +--DSH_HOME 卷（sessions / attachments / credentials）
[宿主 root / docker socket]  <-- 不暴露给任何应用容器
```

- **信任边界 1**：用户浏览器 ↔ Caddy（内网 + HTTPS，v1 已定）。
- **信任边界 2**：用户容器 ↔ 自己子目录（mount namespace）。
- **信任边界 3**：管理员文件服务 ↔ 工作区根（只读/读写分开，审计）。
- **信任边界 4**：文件服务 ↔ DSH_HOME（**不存在任何路径**，这是“对话不可视”的根）。
- **信任边界 5**：宿主 root（不在应用审计覆盖内，靠 runbook + OS 审计）。

### 9.2 威胁表

| # | 威胁 | 路径 | 影响 | 缓解 | 残余风险 |
| --- | --- | --- | --- | --- | --- |
| T1 | 管理员/服务读对话 | 误挂 `DSH_HOME`、代理 DSH API、复用 owner cookie | 全部会话与附件泄露 | 独立容器 + 启动断言 mounts + 无 DSH 凭据/网络路由 | 配置漂移靠 CI/启动检查兜底 |
| T2 | 普通用户读他人文件 | 用户容器挂到卷根、共享可写目录、路径逃逸 | 跨用户泄露 | 只挂自己 subpath；卷根永不进用户容器；workdir 固定 | Docker/编排配置错误；需启动断言 |
| T3 | 用户内容攻击管理面 | 符号链接 `/secret`、`..`、硬链接、FIFO/device、zip bomb、文件名注入 | 管理服务读宿主其他文件 / RCE / 日志伪造 | openat2 `RESOLVE_BENEATH` + `RESOLVE_NO_SYMLINKS`；只接受 `S_ISREG`；不解压；名字转义；上限 | 内核/库 CVE；保持依赖更新 |
| T4 | 管理员写工作区 → 注入用户会话 | 放 `AGENTS.md`、改脚本、动 `.git/hooks`、改 `inbox/` | 以用户身份执行代码/指令 | 默认只读；写只允许 quarantine/trash/restore；逐次确认 + 审计；不静默覆盖 | 管理员本来可信；产品需明确“写=可影响会话” |
| T5 | 管理员凭据泄露 | 共享 token、cookie 被窃 | 全量文件外带 | per-admin 账号 + 短 TTL + step-up + 审计；token 不入日志 | 终端被控无法防；靠审计追溯 |
| T6 | 审计绕过 | `docker exec`、宿主直接读、备份通道 | 无记录访问 | runbook 禁止；OS auditd 兜底；备份账号独立；fanotify 检测 | 宿主 root 不可防，制度约束 |
| T7 | 配额 DoS / 磁盘满 | 单用户写满卷，影响所有用户 | 全站不可写 | project quota（块+inode）+ 保留块 + 上传上限 + 告警 | 宿主盘整体故障仍在 |
| T8 | 备份/恢复泄露或复活 | 备份可读、恢复旧文件 | 隐私/完整性 | 备份加密（#28）、恢复走 API + 审计 + 二次确认 | 备份介质管理 |
| T9 | TOCTOU / 部分读 | 检查后替换、并发写 | 读到非预期文件/半截内容 | fd-relative 打开、`RESOLVE_*`、`fstat`、流式；不承诺快照 | 并发写导致内容不一致（业务可接受） |
| T10 | 文件服务被攻破 | 依赖 CVE、配置错误 | 全部工作区可读写（按挂载） | 最小挂载/无 cap/rootfs ro/无出网/只读容器；爆炸半径不含对话 | 工作区本身仍全泄（需求使然） |

**明确不防的**：拿到宿主 root 或 docker socket 的攻击者；管理员把下载的文件转发出去。这两条写进规格，避免给出超出能力的承诺。

## 10. 推荐（决策清单）

| # | 决策 | 理由 | 被否方案 |
| --- | --- | --- | --- |
| D1 | 管理员文件面是**独立容器**，只挂工作区根 | 对话不可视靠拓扑；插件形态天然会碰到 `DSH_HOME` | DSH 插件、`docker exec/cp` |
| D2 | 读容器 `:ro`、写容器 `:rw`，写默认关闭 | 读是需求，写=会话注入能力，必须单独授权 | 单容器 rw 一把梭 |
| D3 | 工作区根 = 一个宿主目录 + 每用户子目录；容器内路径固定 `/data/workspace` | 100+ 用户下挂载/备份/配额都可运维；路径稳定性是会话归属的前提 | 每用户独立卷（无隔离增益、N 个挂载） |
| D4 | 目录名用不可变 user-id，不用用户名 | 改名不破坏历史；字符集可白名单 | 用户名/邮箱做目录名 |
| D5 | 用户容器只挂自己子目录（bind 或 `volume-subpath`） | Docker 官方语义 + 本机实测；卷根永不进用户容器 | 挂卷根 + 应用层过滤 |
| D6 | 文件打开用 `openat2`（`RESOLVE_BENEATH`/`NO_SYMLINKS`/`NO_MAGICLINKS`），fd-relative | 防路径穿越/符号链接/TOCTOU；`realpath` 前缀检查不够 | `realpath`+前缀、纯字符串校验 |
| D7 | 管理员服务跑 uid/gid 1000；不启 userns-remap；不开 `DAC_OVERRIDE` | 能读 DSH 的 `0600` 文件；UID 不提供隔离，隔离靠 mount namespace | root + DAC_OVERRIDE、daemon 级 userns-remap |
| D8 | 写只允许 `_admin-uploads/`、`_admin-trash/`、恢复；不静默覆盖用户文件 | 写会注入用户会话；quarantine 保留可追溯性 | 直接覆盖/原地编辑 |
| D9 | 审计 JSONL、默认仅元数据、读与拒绝都记、内容操作 fail-closed、哈希链 + 远端镜像 | 回答“谁何时看了/改了什么”，且成本可控 | 内容级审计（默认）、只记写、只存本地 |
| D10 | 配额 = xfs `prjquota`（或 ext4 `project`+`prjquota`）每用户 project id，块+inode | 内核强制、100+ 可运维；`du` 只能做报表 | `du` 软配额、overlay2 size |
| D11 | 下载流式 + Range；文本预览 ≤2 MiB；不解压、不服务端解码图片/SVG；上传 ≤1 GiB、禁止覆盖 | 避免把管理面变成解析器攻击面/内存炸弹 | 在线预览一切、服务端解压 |
| D12 | 只做文件名搜索，不做全库全文搜索 | 全文搜索=批量读+二次落盘，隐私与审计成本不值得 | 全文索引 |
| D13 | 工作区页面固定告知“管理员可见；对话不会展示，除非你写进工作区” | 用户知情是边界的一部分 | 只写进内部文档 |
| D14 | 导出对话默认落浏览器下载目录，不默认写 workspace；确认导出到 workspace 时提示可见性 | 需要 #34 确认 DSH 是否有导出功能（needs-info） | 默认写工作区 |

## 11. 未决项与 needs-info

| # | 问题 | 依赖 | 当前条件性结论 |
| --- | --- | --- | --- |
| N1 | 管理员是否有**写/删**权，还是只读？ | #23（管理员界面与权限边界） | 默认只读；写=quarantine/trash/restore，独立授权与审计；如产品只要备份/排障，只读就够 |
| N2 | 管理员身份与 RBAC 怎么落（per-admin 账号、`auditor`、step-up）？ | #28（合拢 v2 规格） | 审计必须 per-admin；共享 token 只配机器账号；文件读/写/审计三种 scope |
| N3 | DSH 0.2.2-rc.5 是否有“导出会话”功能？默认落点？workspace 内是否会出现 DSH 自身目录（`.dsh` 等）？ | #34（DSH seams，并行中） | 若有导出：默认浏览器下载，不写 workspace；若 workspace 有 DSH 内部目录，管理员面按普通文件处理但在 UI 标注“系统目录”，并核对 #34 后再决定是否隐藏 |
| N4 | 管理员服务能否复用现有 `plugin-admin` 的 token/审计通道？ | #34 | 不建议：文件面需要 per-admin 身份与独立 fail-closed 语义，复用共享 token 会丢“谁看的” |
| N5 | 宿主工作区文件系统类型与 Docker data-root 布局（xfs/ext4、`prjquota` 是否已开）？ | 部署票 | 硬前置：必须支持 project quota；否则先做文件系统迁移，不要用 `du` 假配额上线 |
| N6 | 配额值、保留期、审计保留期、备份介质与加密 | #28 | 给默认值（如 10 GiB / 180 天 / 365 天），由 #28 定稿 |
| N7 | 管理员能否在 UI 里看到用户工作区的“导出文件”标注/来源？ | #23 + #34 | 建议导出统一落 `_exports/`（用户侧）或下载目录（浏览器），便于区分 |

## 12. 本机实测记录（2026-11-30）

环境：Windows 11 + Docker Desktop，Docker 28.3.3、Compose v2.39.2-desktop.1、Linux 容器（`node:24-bookworm-slim`）。所有资源用前缀 `r31-` 隔离，测试后已删除卷与网络。

| # | 实验 | 结果 |
| --- | --- | --- |
| 1 | `docker run --mount type=volume,src=r31-vol,dst=/w,volume-subpath=carol`（carol 不存在） | daemon 报错：`cannot access path /var/lib/docker/volumes/r31-vol/_data/carol: lstat ...: no such file or directory`；确认“子目录必须先存在” |
| 2 | alice 容器 `volume-subpath=alice` | `ls /w` 只有自己的文件；`test ! -e /w/bob` 通过；`readlink -f /w/upbob` → `/bob`（相对链接在自己的命名空间里解析，不是卷里的 bob） |
| 3 | `volume-subpath=alice,ro` 下 `touch /w/new.txt` | `Read-only file system`（exit 1） |
| 4 | 管理面模拟：同时挂工作区根（rw）与 `/secret`（ro），alice 预置 `evil -> /secret`、`upbob -> ../bob` | `cat /workspaces/alice/evil/s.txt` → `TOP-SECRET-DSH-HOME`；`cat /workspaces/alice/upbob/b.txt` → `bob`。**符号链接跨出工作区子树，`:ro` 不阻止读** |
| 5 | alice 目录 root:root 0755，uid 1000 容器写入 | `touch: cannot touch '/w/y': Permission denied`；`chown -R 1000:1000` 后可写 |
| 6 | uid 1000 创建 `0600` 文件；uid 1001 读取 | `cat: /w/secret0600: Permission denied`；uid 1000 读取成功 |
| 7 | Compose 长语法 `volumes: [{type: volume, source: r31-vol, target: /w, read_only: true, volume: {subpath: alice}}]` | Compose v2.39.2 接受；容器只看到 alice 的文件；写操作 `Read-only file system` |

**未验证**：宿主 xfs/ext4 project quota（本机宿主是 Windows，无法装 xfs）；`volume-subpath` 与 local-driver bind 卷的组合（推荐用宿主目录 bind 时需在目标 Linux 上验证一次）；5.12 之前内核的递归只读；`userns-remap` 下的卷属主。这些都写进 §11 的部署前置。

## 13. 来源

DSH 上游（`dsh-v0.2.2-rc.5` tag）：

- [workspace.md](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/subsystems/workspace.md)、[persistence.md](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/subsystems/persistence.md)
- [workspace-files README](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/api/workspace-files/README.md)
- [fs-local README](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/fs/fs-local/README.md)、[fs-sandbox README](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/fs/fs-sandbox/README.md)
- [session-persistence-jsonl README](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/session/session-persistence-jsonl/README.md)、[attachment-local store.ts](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/attachment/attachment-local/src/store.ts)
- 本机既有笔记：`research/dsh-file-model.md`（票 #8，分支 [`research/dsh-file-model`](https://github.com/Ar1-s/dsh_dev/blob/research/dsh-file-model/research/dsh-file-model.md)）

本仓库：

- [docs/specs/v1-intranet-server.md](../docs/specs/v1-intranet-server.md)（L79/L103/L109/L158-175/L219-221/L805/L875/L1130）
- [plugins/dsh-plugin-admin/README.md](https://github.com/Ar1-s/dsh_dev/blob/main/plugins/dsh-plugin-admin/README.md)、[deploy/sandbox/README.md](https://github.com/Ar1-s/dsh_dev/blob/main/deploy/sandbox/README.md)
- [docs/acceptance/plugin-admin-local-setup-2026-11-30.zh.md](https://github.com/Ar1-s/dsh_dev/blob/main/docs/acceptance/plugin-admin-local-setup-2026-11-30.zh.md)

Docker / 内核：

- [Volumes](https://docs.docker.com/engine/storage/volumes/)、[Bind mounts](https://docs.docker.com/engine/storage/bind-mounts/)、[userns-remap](https://docs.docker.com/engine/security/userns-remap/)、[overlayfs driver](https://docs.docker.com/engine/storage/drivers/overlayfs-driver/)
- [compose-spec schema](https://github.com/compose-spec/compose-spec/blob/main/schema/compose-spec.json)（`volume.subpath`）
- [openat2(2)](https://man7.org/linux/man-pages/man2/openat2.2.html)、[fanotify(7)](https://man7.org/linux/man-pages/man7/fanotify.7.html)、[xfs_quota(8)](https://man7.org/linux/man-pages/man8/xfs_quota.8.html)、[ext4(5)](https://man7.org/linux/man-pages/man5/ext4.5.html)、[setquota(8)](https://man7.org/linux/man-pages/man8/setquota.8.html)、[proc_sys_fs(5)](https://man7.org/linux/man-pages/man5/proc_sys_fs.5.html)
