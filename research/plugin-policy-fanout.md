# 插件全局开关的 fan-out 机制（研究笔记）

> 票：[#33「插件全局开关的 fan-out 机制」](https://github.com/Ar1-s/dsh_dev/issues/33) · map [#22「DSH 内网服务器 v2：多用户空间隔离与管理员权限」](https://github.com/Ar1-s/dsh_dev/issues/22)
> 研究日期：2026-11-30 · 目标版本：DeepSeek Harness **0.2.2-rc.5**（本机已安装的 Electron Desktop，profile=`desktop`）
> 范围：只回答票面五个问题——状态存哪里、每用户 profile 复制还是共享、即时 fan-out 怎么做/怎么失败、下次启动怎么收敛、普通用户怎么拒绝、审计怎么留。不写产品代码，不替维护者决定产品语义。
> 标记：**[已核实]** 来自 rc.5 源码/包内 README/仓库规格；**[推断]** 由已核实事实推出、未做多实例实测；**[未证实]** 需要原型或线上验证。
> DSH 源码路径均相对安装目录 `.../resources/app.asar/dsh/node_modules/`。仓库路径相对仓库根。

## TL;DR

- **插件状态是 profile 的文件状态，不是数据库。** 行开关在 `profiles/<name>/cordis.patch.yml`，bundle 选择在 `package.json` 的 `dsh.profile.bundles`，安装包在 `node_modules`/依赖里；没有中央状态，也没有“期望状态 vs 实际状态”的分离。**[已核实]**
- **每用户 profile 必须独立可写，不能共享只读。** 启动时 `prepareProfile()` 总会重写 profile 目录里的 `cordis.yml`；共享只读目录直接启动失败。共享可写虽然能启动，但所有实例互相看见、互相改，而且每用户都是该实例 owner，管理员专用开关无法成立。**[已核实]**
- **即时 fan-out 技术可行，但真正的门槛是 owner 凭据，不是 admin token。** `/api/admin/plugins/*` 是 Connection 的 exact Fetch route，只有 owner Peer 能到；admin token 是在 owner 之后才检查的。中央控制面必须为每个实例拿到一份 owner 会话（launch token 换 cookie，或实例内 sidecar 代理），不能只带一个共享 token 调所有实例。**[已核实 / 推断]**
- **admin API 已经是幂等的、有明确结果码的。** 重复 toggle 返回 `changed:false`；结果有 `applied` / `restart-required` / `overridden` / `failed` / `cancelled`；`overridden` 表示“写入成功但被更高层压住”，绝不能算成功。**[已核实]**
- **没有跨实例事务，也没有真正的回滚。** 失败/超时后只能：查每实例实际状态、幂等重试、必要时做补偿 toggle。补偿也会失败，所以回滚状态必须允许 `rollback_partial`；下次启动的 policy 渲染必须回到回滚后的期望值，否则重启会把旧变更又带回来。**[推断]**
- **下次启动的干净做法是：中央 policy 表 + 启动前渲染每个 profile 的 `cordis.patch.yml`。** 不要用 home 级 patch 或 `--patch` overlay 当 policy 层：它们优先级高于 profile patch，而当前 admin API 只写 profile patch，会造成 API 返回 `overridden`。**[已核实 / 推断]**
- **原生 Plugins 页在 rc.5 里是“受保护行”，不能靠受支持的开关隐藏。** `@deepseek-ai/dsh-client-ui-plugin-manager` 在 `PROTECTED_PLUGINS` 中，`listPlugins()` 会标 `management-required`，admin API 返回 409。想在普通用户界面里真正隐藏它，只能改客户端 bundle（自定义 `dsh-web-app`）或在启动渲染时绕过 manager 的保护直接写 `disabled`，后者会移除页面提供的服务，属于维护者要拍板的产品改动。**[已核实 / 推断]**
- **普通用户拒绝不能依赖 DSH 内置权限。** rc.5 只有 owner / 非 owner 两类 Peer；每个已认证浏览器都是 owner，`remote-access` 对 owner 从不检查。每用户独立实例时，该用户就是自己实例的 owner，DSH 内部没有任何规则能拒绝他调 `pluginManager/*`。拒绝必须落在网关路径/方法、网络隔离和 admin token 上。**[已核实]**
- **一致性没有全局原子时刻。** 可达且 HMR 生效的实例在 fan-out 完成后一致；HMR 关闭的实例要重启；不可达/重启中的实例在下次启动渲染后一致。系统必须把这个差异显式暴露成 `partial` / `pending_restart` / `unreachable`，不能用一个 200 掩盖。**[推断]**

## 票面问题速查

| 票面要求 | 本文结论 | 详见 |
|---|---|---|
| 插件状态存哪里 | 四类文件状态：profile patch、bundle 列表、依赖、启动根锚点 | §2 |
| 每用户 profile 复制还是共享只读 | 必须复制为独立可写 profile；共享只读启动失败，共享可写没有管理员边界 | §3 |
| 即时 fan-out 到每实例 admin API | 技术可行，但 exact route 只对 owner 开放，中央需为每实例准备 owner 会话；已有幂等/结果码，缺跨实例事务与回滚 | §4 |
| 下次启动生效：中央 policy + 渲染 | 可行；policy 写中央表，启动前渲染 profile patch；不要用 home/overlay 层 | §5 |
| 普通用户拒绝 | 不能靠 DSH 内置权限；靠网关按路径拒绝 + 网络隔离 + admin token；原生页隐藏需改 bundle/核心 | §6 |
| 审计 | 实例审计缺 request id/管理员身份/拒绝记录；中央审计为准 | §7 |

## 1. 结论边界

票 #33 是研究票，不是实现票。以下内容属于别的票，本文只指出接口和约束，不替它们做决定：

- **#26 产品语义**：即时生效还是下次启动生效、部分失败是否自动回滚、用户是否看到“插件被禁用”、是否允许按用户/组例外、是否通知用户重启。
- **#25 隔离拓扑**：每用户独立容器、独立进程，还是共享进程 + 核心多租户改造。
- **#34 认证接缝**：管理员是谁、普通用户怎么登录、每实例 owner 凭据怎么发、cookie/会话怎么隔离。
- **#28 合拢规格**：把本文的机制裁剪成 v2 规格和验收清单。

因此本文给出的是“在每用户独立 DSH 运行时（或备选拓扑）下，机制上可行/不可行什么”，以及一个可被 #26/#25/#34 取舍的状态机，不是最终产品决定。

## 2. DSH 插件状态到底存在哪里

### 2.1 四类状态

| 状态 | 位置 | 谁写 | 说明 |
|---|---|---|---|
| 单行启用/禁用 | `$DSH_HOME/profiles/<name>/cordis.patch.yml` 的 override 行 | `pluginManager.setPluginEnabled()`、手工编辑、启动渲染器 | 只记“与 bundle 默认不同的部分”；行不存在时按 bundle 层的 `disabled` 决定 |
| bundle 是否在组合里 | `$DSH_HOME/profiles/<name>/package.json` 的 `dsh.profile.bundles` 有序数组 | `setBundleEnabled()`、安装器、启动模板 | 顺序就是 patch 层顺序；改动是 profile 级 |
| 安装包与版本 | 同目录 `package.json` 依赖、`pnpm-lock.yaml`、`node_modules/` | pnpm / 安装器 | v1 不做运行时 install/remove；bundle 安装/删除才需要写这里 |
| 启动根锚点 | 同目录 `cordis.yml` | **每次启动由 DSH 重写** | 只是 loader 的 include 根，不是用户状态；重写内容是注释头 + `[]` |

来源：`@deepseek-ai/dsh-plugin-manager/src/patch.ts:25-78`、`@deepseek-ai/dsh-plugin-manager/README.md`、`@deepseek-ai/dsh/src/profile-boot.ts:81-85,194-200`。

### 2.2 `writePluginEnabled()` 的精确语义

`@deepseek-ai/dsh-plugin-manager/src/patch.ts:25`：

```ts
writePluginEnabled(profile: ProfileContext, id: string, name: string, enabled: boolean): Promise<boolean>
```

行为（`patch.ts:25-78`）：

1. 读 `profile.patchPath`；文件不存在按 `'[]\n'` 处理。
2. 用 YAML `parseDocument` 保留注释；找**最后一个** `id` 匹配、没有 `insert`、`name` 为空或等于目标模块名的 override。
3. 用 `composeEntries([...bundlePatches, ...patches.toSpliced(index, 1)])` + `flatten` 计算“如果没有这条 override，组合的隐含状态是什么”。
4. 如果 override 只剩 `id`/`disabled`，且与新 `enabled` 对应的隐含状态一致，就删掉这条 override（把 `commentBefore` 移到下一项/序列/文末）。
5. 否则写 `disabled: !enabled`；没有匹配项时先算隐含状态，再 `document.add({ id, disabled: !enabled })`。
6. `writeFileAtomic(filename, String(document), { mode: 0o600 })`。

两个容易踩的细节：

- `disabled: !!js "..."` 的表达式行**永远不会匹配**，override 会保留；动态条件行不能靠这个函数静默改掉。**[已核实]**
- `changed` 不是“有效状态变了”，而是“磁盘状态变了”。删掉一条冗余 override 也可能让 `changed:true`，但有效状态没变。中央判定要用 `application` + 查询到的 `enabled`，不能只看 `changed`。**[已核实]**

### 2.3 `setPluginEnabled()` 的调用链

`@deepseek-ai/dsh-plugin-manager/src/index.ts:928-939`：

```ts
@Remote
setPluginEnabled(id: PluginEntryId, enabled: boolean): Promise<ChangeResult> {
  return this.change(result => this.configure(async () => {
    const row = (await this.listPlugins()).find(item => item.entryId === id)
    if (row === undefined) throw new ManagementFailure('unknown-plugin')
    if (row.readOnlyReason !== undefined) throw new ManagementFailure(row.readOnlyReason)
    await writePluginEnabled(this.profile, row.patchId, row.moduleName, enabled)
    Object.assign(result, await this.reload(enabled ? [row.patchId] : []))
    const current = (await this.listPlugins()).find(item => item.entryId === id)
    return current?.enabled !== enabled && this.ownerContext.get('hmr') !== undefined
      ? 'overridden' : undefined
  }), { stage: 'enable', target: id, enabled }, 'plugin')
}
```

- `configure()`（`index.ts:1312-1316`）：有 HMR 时 `hmr.runExclusive(apply)`，把管理写入与 HMR 重组合串行；没有 HMR 时直接执行。**[已核实]**
- `reload()`（`index.ts:1349-1359`）：没有 HMR 时只做组合校验并返回 `{warnings:[]}`（即“已保存、未应用”）；有 HMR 时 `hmr.reconcileProfile(requiredIds)`，若有 `restartReason` 就返回。**[已核实]**
- `change()`（`index.ts:1361-1415`）：整个操作包在 `withFileLock(join(profile.dir,'package.json'), ..., {waitMs: lockWaitMs})` 里；初始结果按有无 HMR 设 `applied` 或 `restart-required`/`no-hmr`；异常 `InstallCancelledError → cancelled`，其余 `failed` + `managementError`；`changed = before !== diskState()`；最后发 `plugin-manager/changed`。**[已核实]**
- 这个文件锁是**同一 profile 目录的跨进程锁**，不跨实例同步运行时；HMR watcher 自己也不拿这个锁。**[已核实]**

### 2.4 结果类型与事件

`@deepseek-ai/dsh-plugin-manager/src/types.ts:170-195`：

```ts
interface ChangeResult {
  changed: boolean
  application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
  restartReason?: RestartReason
  stage: 'install' | 'enable' | 'remove'
  target: string
  enabled?: boolean
  error?: ManagementError
  warnings?: string[]
  ...
}
```

`types.ts:408-455`：

- `plugin-manager/operation`：started / settled（application、changed、errorCode、restartReason）/ unknown，`@mode parallel`，订阅者不阻塞管理。
- `plugin-manager/changed`：只在 manager 操作后发。包内注释明确：**HMR watcher 或 CLI/手工编辑产生的 patch 代次不会发这个事件**。**[已核实]**

这条对审计和一致性很关键：如果控制面绕过 admin API 直接写 profile 文件，实例不会发 `changed`，中央也拿不到 HTTP 结果；只能靠文件系统/HMR 的副作用，无法确认应用结果。

## 3. 每用户 profile：复制还是共享只读

### 3.1 共享只读在 rc.5 直接不成立

`@deepseek-ai/dsh/src/profile-boot.ts:194-200`：

```ts
export function prepareProfile(name: string, userLayer = true, fromDefaultProfile?: string): ProfileContext {
  const profile = loadProfile('dsh', name, INSTALL_ANCHOR, undefined, { userLayer })
  writeFileSync(join(profile.dir, PROFILE_ROOT_FILENAME), PROFILE_ROOT_CONFIG)
  ...
}
```

`PROFILE_ROOT_CONFIG` 是注释头 + `[]`（`profile-boot.ts:81-85`）。`PROFILE_ROOT_FILENAME` 是 `cordis.yml`。所以：

- 即使 profile 的 `cordis.patch.yml` 只读、`node_modules` 只读，**profile 目录本身必须可写**，否则启动第一步就失败。
- 共享只读 profile 不能作为“多实例共用一份配置”的方案。**[已核实]**

### 3.2 共享可写也不成立

技术上，多个进程共用同一个可写 profile 目录可以启动（`cordis.yml` 每次写同样内容，通常不冲突），但：

1. **没有管理员专用。** 每个实例的浏览器都是 owner；谁能操作自己的实例，谁就能改这份共享 profile，从而影响所有用户。rc.5 没有“只读普通用户”的角色。**[已核实]**
2. **用户之间的插件状态互相污染。** 一个人启用/禁用，所有人下次启动/下次 HMR 都变；这不是“全局 policy”，而是“谁都能改的共享文件”。
3. **写锁只按 profile 目录串行化 manager 操作，不构成权限边界。** 能写文件的人可以绕过锁直接写。**[已核实]**
4. **HMR 会各自重组合，但没有一致性屏障。** 每个实例只知道自己看到的那次写入。**[推断]**

结论：**每用户一份独立可写 profile，从同一 seed 复制**；bundle 安装包可以共享只读存储（待验证），但 profile 目录和 `$DSH_HOME` 必须是每用户隔离的。**[推断，待 #25 原型验证]**

### 3.3 `$DSH_HOME` 也不能共享

Connection 的 cookie 签名密钥是 owner-scoped 的 `client-connection/browser-session` 凭据记录，持久化在 `$DSH_HOME/.credentials.yaml`（`@deepseek-ai/dsh-client-connection/README.md`）。共享 `$DSH_HOME` 意味着：

- 所有实例共用同一份 cookie 签名密钥、模型 API key、session 历史、审计目录；
- 一个实例的浏览器 cookie 是否会被另一个实例接受，取决于 cookie 的 host/port 作用域和认证流程，**不能假设天然隔离**；
- 用户 A 的凭据/会话可能被用户 B 的实例读到（如果文件权限也不隔离）。

所以每用户实例至少要独立 `DSH_HOME` + 独立 UID/容器；同一宿主不同端口不足以构成安全边界。**[已核实（密钥位置）/ 推断（跨实例后果）]**

## 4. 即时 fan-out：admin API 能做什么、缺什么

### 4.1 当前 admin API 的契约

`plugins/dsh-plugin-admin/` 是仓库里的薄插件，只做 row 级 list/toggle：

- 路由：`ADMIN_PATH = '/api/admin/plugins'`，`TOGGLE_PATH = '/api/admin/plugins/toggle'`（`src/admin-api.js:7-8`）。
- 注册：`ctx.connection.fetch.register({ path: ADMIN_PATH, methods:['GET'], requestBody:'buffered', fetch: ... })` 与 `{ path: TOGGLE_PATH, methods:['POST'], ... }`（`index.js:14-34`）。
- 鉴权：先过 Connection 的 owner 检查，再要求 `X-Admin-Token` 与 `DSH_PLUGIN_ADMIN_TOKEN` 的 SHA-256 `timingSafeEqual`；token 缺失/短于 32 字符 → 503 `admin-token-unconfigured`；错误 → 401 `admin-token-invalid`（`src/admin-api.js:38-50,161-184`）。
- 列表：`pluginManager.listPlugins()` + `listBundles()`，投影 `entryId/patchId/bundle/moduleName/name/enabled/readOnlyReason`，`protocol:1`（`src/admin-api.js:221-239`）。
- toggle body：`{ entryId: string, enabled: boolean }`；未知 entry → 404 `unknown-entry`；只读行 → 409 `management-required` / `unaddressable`；native 结果透传（`src/admin-api.js:241-305`）。
- 成功响应：`{ ok:true, entryId, enabled, changed, application, restartReason?, error? }`。
- 幂等：`setPluginEnabled` 找到行后写 patch；重复同值不会新增 override，`changed:false`；HTTP 仍是 200。**[已核实]**
- 审计：每个被接受的 toggle 写一条 JSONL（`src/audit.js`）；拒绝请求不写；审计写失败只 `console.error`，不改 HTTP 结果。

响应到中央状态的分类：

| admin API 的 `application` | 含义 | 中央应记为 |
|---|---|---|
| `applied` | 已写入并已重组合 | `applied` |
| `restart-required` | 已写入，但要重启才生效（`no-hmr`、`package-moved`、host module 等） | `restart_required` |
| `overridden` | 写完后又查到 `enabled != desired`，被更高层/其他机制压住 | `conflict`，**不是成功** |
| `failed` | native 操作失败，`error.code` 有原因 | `failed` |
| `cancelled` | 被取消（当前主要给 install 用） | `failed`/`cancelled` |

注意 `overridden` 的判定只发生在“有 HMR”时（`index.ts:937-938`）：写完 → reload → 再查一次；如果还是不等于 desired，就返回 `overridden`。这意味着它可能是“写入后又被另一个写者覆盖”，不是“这次写入无效”。中央必须把它当冲突，重新读状态并告警。**[已核实 / 推断]**

### 4.2 真正的缺口：exact route 只对 owner 开放

`@deepseek-ai/dsh-client-connection/src/rpc-host.ts:215-223`：

```ts
const route = this.fetchRoutes.get(pathname)
if (route?.methods.has(request.method) === true) {
  // Exact routes bypass Gateway access checks, so only the owner reaches them.
  if (peer.principal.kind !== 'owner') return new Response('forbidden', { status: 403 })
  return route.fetch(request)
}
```

`/api/admin/plugins` 是 exact route。于是：

- **只带 `X-Admin-Token` 不够**。非 owner 连 handler 都到不了，直接 403；没有 owner 会话时，正确 token 也只能得到 403，而不是 401。
- **admin token 是“owner 之后的第二道门”**，不是第一道门。
- 中央控制面要调每个实例的 admin API，就必须为每个实例准备一份 owner 会话。**[已核实]**

每实例的 owner 会话怎么来，有四条路：

| 方案 | 做法 | 优点 | 代价/风险 |
|---|---|---|---|
| A. 控制面持有 launch token | 启动 DSH 时捕获 stdout/URL 里的随机 launch token；`GET /connect?token=...` 换 owner API cookie，保存 cookie，后续调 admin API | 不改 DSH；用现成协议 | 控制面持有“每实例的完整 owner 权限”；token 每次进程重启都变；存储/轮换/泄露爆炸半径大 |
| B. 实例内 sidecar/agent | 每个实例旁挂一个 agent，由它持有 launch token 并换 cookie；控制面用 mTLS 调 agent，agent 再调本机 admin API | owner 凭据不离开实例；可按实例限权/审计；重启自愈 | 多一个组件；要维护 agent 生命周期；仍需要实例内 Trust |
| C. 直接写 profile 文件 | 控制面通过共享卷/容器文件系统写 `cordis.patch.yml`，靠 HMR 或重启生效 | 不需要 owner cookie；启动渲染本来就要写文件 | 没有 HTTP 结果/审计/错误码；HMR 关时只能重启；共享卷本身是权限边界 |
| D. 改 DSH 加服务鉴权 | 给 admin API 增加非 owner 的服务身份/独立端口 | 最干净 | 核心改动，超出 v1；应归 #34 评估 |

推荐组合：**B 做即时 fan-out，C 只做启动前渲染，A 作为没有 sidecar 时的退化方案，D 留给后续版本。** 这是机制建议，不是产品决定。**[推断]**

### 4.3 fan-out 序列

以“管理员把插件 X 从 enabled 改为 disabled”为例：

1. **记录意图**：在一个事务里写 `plugin_policy`（desired=false，revision+1）和 `plugin_policy_op`（`pending`），并记管理员身份、before/after、request id。先落库再发请求，避免控制面崩溃后“到底做没做”说不清。
2. **解析目标**：从实例注册表取该 profile 模板下所有**运行中**实例；`starting/restarting/stopped` 的实例不加入即时 fan-out，标记为 `deferred_to_boot`，由下次启动渲染覆盖。
3. **逐实例解析 entryId**：`GET /api/admin/plugins?q=...` 或全量 list，按 `patchId`/`moduleName` 找到该行的 `entryId`；找不到 → `not_found`；`readOnlyReason` 非空 → `not_applicable`（不要重试）。
4. **发 toggle**：`POST /api/admin/plugins/toggle`，body `{"entryId":"...","enabled":false}`，头带 `X-Admin-Token`、owner cookie、`X-Request-Id`（当前插件不记录这个头，见 §7）。
5. **分类结果**：按 §4.1 表落 `applied` / `restart_required` / `conflict` / `failed` / `not_found` / `not_applicable` / `unauthorized` / `unreachable`。
6. **超时/网络错误**：不要直接记 failed；先记 `unknown`，用同一实例的 `GET /api/admin/plugins` 重查实际 `enabled`。等于 desired → `applied`；不等于 → 重试 toggle；GET 也失败 → `unreachable`。
7. **重试**：只对 `unknown`/`unreachable`/5xx 做有界重试（例如 3 次、指数退避）；每次重试都是同值 toggle，靠幂等保证安全。409/404/401/503 不重试（除凭证轮换后的 401/503 可人工重试）。
8. **聚合**：全部 `applied` → `committed`；全部 `restart_required` 或混合 applied/restart → `pending_restart`；至少一个成功且至少一个失败/不可达/冲突 → `partial`；零成功 → `failed`。
9. **审计 + 展示**：中央审计写操作与每个 target 的结果；管理界面显示“影响 N 个实例，成功 A，待重启 B，失败 C，不可达 D”，失败项可重试/回滚。

并发控制：

- 同一 `(profile_template, patch_id)` 同一时刻只允许一个 op；后到的管理员要么排队，要么带 revision 做 CAS（409 stale）。
- 不同插件可以并行，但要限制总并发（100+ 实例时按 8–16 个 worker 池）。
- 每个实例内部有 `withFileLock(profile/package.json)`，同一实例的并发 toggle 会串行；中央仍应避免对同一实例并发发相反操作，否则最后写入者不确定。

### 4.4 失败、超时、部分成功、幂等、回滚

| 场景 | 处理 | 最终状态 |
|---|---|---|
| 一个实例 200 `applied` | 记成功 | `applied` |
| 一个实例 200 `restart-required` | 记“已保存、待重启”；不要重试 | `restart_required` |
| 一个实例 200 `overridden` | 记冲突；重新 GET 看实际值；告警“有更高层覆盖” | `conflict` / op `partial` |
| 一个实例 200 `failed` | 记失败 + `error.code`；可重试一次（如果是瞬态） | `failed` |
| 请求超时，但实例其实已应用 | 记 `unknown` → GET 重查；等于 desired 就记 `applied`，不再发 toggle | `applied` |
| 请求超时且 GET 也超时 | 记 `unreachable`；不假定失败；下次心跳/启动再收敛 | `unreachable` |
| 一个实例 409 `management-required` | 该行受保护，不能通过 API 改；记 `not_applicable`，不重试 | `not_applicable` |
| 一个实例 404 `unknown-entry` | 行不存在/已漂移；刷新 inventory；仍找不到就记 `not_found` | `not_found` |
| 一个实例 401/503 | 凭证/配置错误；停止对该实例重试，告警；不要把它当插件失败 | `unauthorized` |
| 全部失败 | op `failed`；policy 是否保留 desired 由产品决定（见下） | `failed` |
| 回滚 | 新建一个补偿 op，desired=before；对已应用实例发相反 toggle；更新 policy 回 before；不可达实例记 `rollback_partial` | `rolled_back` / `rollback_partial` |

几个关键决定：

- **超时不是失败。** 网络超时后请求可能已生效；必须用 GET 重查，否则回滚会把已关闭的插件又打开。**[推断]**
- **幂等重试安全。** `setPluginEnabled` 对同值不会新增 override，返回 `changed:false`；所以“重试一次”不会产生重复配置。**[已核实]**
- **回滚不是事务。** 补偿 toggle 也可能失败；且 HMR 已经造成的 UI 卸载、组件内状态丢失不可恢复。回滚只能把“配置/运行时状态”尽量拉回，不能撤销副作用。**[推断]**
- **回滚必须同时改 policy 表。** 否则下次启动渲染还是“变更后”的 desired，实例一重启又变回去。这是最容易漏的一步。**[推断]**
- **失败后 policy 是否保留**：如果 desired 是“禁用”，倾向保留并在下次启动强制执行（安全优先）；如果是“启用”，保留也通常合理，但管理员可能希望“没成功就当没发生”。这属于 #26 的产品语义，本文不替它选。**[推断]**

### 4.5 一致性时间线（回答“开关一次后所有实例何时一致”）

| 实例状态 | 何时一致 | 上限 |
|---|---|---|
| 运行中、可达、HMR 生效 | fan-out 返回 `applied` 后立即一致 | 单实例超时（建议 10s）+ 总 deadline（建议 60s） |
| 运行中、可达、HMR 关闭 | 配置已保存，重启后一致 | 下次重启；无法给固定时间 |
| 运行中、`restart-required`（host module/package moved） | 重启后一致 | 下次重启 |
| 不可达 / 正在重启 / 停机 | 下次启动渲染 policy 后一致 | 下次启动；可能无限期，直到实例回来 |
| 部分失败 | 重试成功或管理员回滚后一致；期间是 `partial` | 由重试 SLO/人工决定 |

因此对“开关一次后所有实例何时一致”的准确回答是：**没有单一时刻；系统把每个实例归入“已生效 / 待重启 / 待下次启动 / 失败”四类，并给出可查询的聚合状态。** 如果产品要求“一个时间点全部生效”，只能靠“停掉所有实例 → 改 policy → 全部启动”的维护窗口，不能靠在线 fan-out 做到原子。**[推断]**

### 4.6 崩溃恢复

- `plugin_policy_op` 停在 `pending`/`dispatching`：控制面重启后扫描这些行，按 policy revision 重新解析目标，幂等重发；已 `applied` 的实例返回 `changed:false`，不会重复写。
- 不要相信内存里的“发到哪了”；以 `plugin_policy_target` 的持久状态 + 实例 GET 为准。
- 如果 op 执行期间 policy 被更新的 revision 取代：旧 op 标记 `superseded`，停止重试；新 revision 的 op 负责收敛。旧 op 已经改过的实例由新 op 覆盖。
- 如果控制面在“policy 已写、还没发请求”时崩溃：下次启动渲染会按新 policy 执行；管理界面显示 `pending` 并在控制面恢复后继续 fan-out。这正是“先落库再发请求”的原因。**[推断]**

## 5. 下次启动生效：中央 policy + 启动渲染

### 5.1 policy 表

建议的最小模型（Postgres，符合 #25 的 100+ 账号规模）：

```sql
plugin_policy(
  profile_template text not null,
  patch_id         text not null,   -- cordis.patch.yml 里的行 id，也就是 listPlugins().patchId
  desired_enabled  boolean not null,
  revision         bigint not null,
  updated_by       text not null,
  updated_at       timestamptz not null,
  primary key (profile_template, patch_id)
)

plugin_policy_op(
  op_id        uuid primary key,
  profile_template text not null,
  patch_id     text not null,
  before_enabled boolean not null,
  after_enabled  boolean not null,
  revision     bigint not null,
  actor        text not null,
  request_id   text not null,
  status       text not null,       -- pending/dispatching/committed/pending_restart/partial/failed/rolled_back/rollback_partial/superseded
  started_at   timestamptz not null,
  finished_at  timestamptz
)

plugin_policy_target(
  op_id        uuid not null,
  instance_id  text not null,
  status       text not null,       -- applied/restart_required/conflict/failed/not_found/not_applicable/unauthorized/unreachable/unknown
  http_status  int,
  application  text,
  restart_reason text,
  error_code   text,
  observed_enabled boolean,
  attempts     int not null default 0,
  updated_at   timestamptz not null,
  primary key (op_id, instance_id)
)
```

为什么用 `patch_id` 而不是 `entryId`：

- `entryId` 是运行时 inventory 的 id；`patchId` 是 profile patch 里的稳定行 id（`listPlugins()` 返回的 `patchId`，来自候选 override 的 `id`）。启动渲染不需要先启动实例就能按 `patch_id` 写 override。**[已核实]**
- `entryId` 在 fan-out 时按实例解析；同一个 `patch_id` 在不同实例应映射到同一个 `entryId`，但要允许实例返回 404（漂移）。**[推断]**
- 如果某行 `readOnlyReason: 'unaddressable'`（没有唯一 patch target），policy 表无法寻址；这类行不能进入全局开关，或只能通过自定义 bundle 处理。**[已核实]**

### 5.2 渲染算法

在实例启动前（`prepareProfile()` 之前或之后、loader 读 patch 之前均可；关键是不要有并发 manager/HMR 写者）：

1. 确保该 profile 已存在：先按模板复制 seed/初始 profile；**再**读 `cordis.patch.yml`（不存在按 `[]`）。不要对共享模板直接渲染，否则会把一个用户的状态写进所有实例的源。
2. 对 policy 中每个 `(profile_template, patch_id)`：
   - 找最后一个 `id` 匹配、无 `insert`、`name` 为空或匹配的 override；
   - 有则设 `disabled = !desired_enabled`；没有则追加 `{ id: patch_id, disabled: !desired_enabled }`；
   - 保留其他行、注释、`!!js` 行；用 YAML Document 修改，不要字符串拼接。**[推断]**
3. 校验组合：用 app-boot 的 `composeEntries`/`flatten`（或 `--dump-config`）确认没有重复/非法行；解析失败时**不要带病启动**，按产品策略 fail-closed 或启动上一个已知良好版本并告警。
4. `writeFileAtomic(..., { mode: 0o600 })`。
5. 启动 DSH；等 ready 后调 `GET /api/admin/plugins` 验证 policy 行实际 `enabled` 等于 desired；不等则记录 drift，并按 §4 的 fan-out 修正（此时实例已能接受 admin 调用）。
6. 才开始把用户流量路由到该实例。

为什么不用 home 级 `cordis.patch.yml` 或 `--patch`：

- 层顺序是：bundle 层 → profile `cordis.patch.yml` → **home `cordis.patch.yml`** → `--patch` overlays → telemetry（`@deepseek-ai/dsh/src/profile-boot.ts:211-235`）。home/overlay 的优先级高于 profile patch。**[已核实]**
- 当前 admin API 只写 profile patch。如果 policy 写在 home/overlay，admin API 写 profile patch 后仍会被 home/overlay 压住，返回 `overridden`，等于 fan-out 永远不生效。**[已核实 / 推断]**
- 如果一定要用 home/overlay 做 policy，就必须让 fan-out 也写同一层（当前 API 不支持），或者先删除 home/overlay 中的对应行；这会引入两套写者，复杂度不值得。**[推断]**

### 5.3 seed 刷新与升级

- v1 runbook 的 entrypoint 在 seed 刷新时会备份旧 profile、复制新 seed、**恢复用户 `cordis.patch.yml`**（`docs/runbooks/plugin-admin-production.md`）。v2 若沿用这个模式，policy 行会随用户 patch 保留；但新镜像可能改变 bundle 默认值，必须在启动渲染时重新计算并报告 orphan。**[已核实（v1 行为）/ 推断（v2）]**
- 更稳的做法：每次启动都从中央 policy 重新渲染，不依赖“上次写在 profile 里的行”。这样镜像升级、seed 替换、用户误改都能收敛。
- 如果 policy 行对应的 `patch_id` 在新 bundle 中不存在：不要静默删除 policy；标 orphan、告警，并让管理员决定是删除 policy 还是更新 bundle。**[推断]**

### 5.4 运行中实例要不要提示重启

- 有 HMR 且 `application='applied'`：不需要重启；但被禁用的插件 UI 会卸载，组件内未保存状态会丢（v1 规格已说明）。
- 有 HMR 但返回 `restart-required`（`package-moved`、host module、module comparison 等）：配置已保存，实例仍跑旧组合；管理界面必须显示“待重启”。
- 没有 HMR：`application='restart-required'`、`restartReason='no-hmr'`；同样必须显示。
- **用户侧没有自动提示。** 原生 Plugins 页的 refresh toast 只在页面打开时存在；如果页面被隐藏/用户不看它，用户不会知道“有插件将在重启后消失”。要提示只能：
  - 网关在页面注入 banner（需要改前端/反代逻辑）；
  - 写一个小 UI 插件订阅 `plugin-manager/changed`/策略事件（属于产品代码）；
  - 或者接受“重启后静默生效”，由 #26 决定。
- `restartReason` 的取值来自 `dsh-plugin-manager` 的 `RestartReason`（`no-hmr`、`package-moved`、`host-module`、`unmanaged-plugin`、`module-comparison` 等）；不同值对用户解释不同。**[已核实]**

## 6. 普通用户拒绝

### 6.1 为什么 DSH 内置权限不够

- rc.5 的权限模型只有 owner / 非 owner 两类 Peer；`remote-access` 明确 **owner 从不检查**，`remoteAccess/follow` 永远允许。**[已核实]**
- Web carrier 下每个已认证浏览器都是 `ctx.connection.browserPeer`，principal=`owner`；`/connect?token=` 换出来的 API Peer 也是 owner。**[已核实]**
- `pluginManager/listBundles` 的页面 access 检查是 `remoteAccess.whenAccess(...)`；owner 永远有 access，所以页面注册/可见性不会被“普通用户”身份挡住。**[已核实]**
- 每用户独立实例时，该用户就是该实例的 owner；他调自己实例的 `pluginManager/setPluginEnabled` 在 DSH 看来完全合法。**[已核实 / 推断]**

因此：**“普通用户不能改插件”必须由 DSH 之外的边界保证**，或者把 DSH 改成多租户/非 owner Peer（超出 v1）。

### 6.2 网关按路径/方法拒绝

关键发现：unary RPC 的 endpoint 来自 **URL pathname**，不是 body。`@deepseek-ai/dsh-client-connection/src/rpc-host.ts:361-370` 的 `endpointFromPath(channel, pathname)` 把 `/api/<ns>/<method>` 切成 endpoint；`rpcFetchHandler` 还要求 body 的 `method` 与 path 的 endpoint 一致（`rpc-host.ts:311-338`）。所以网关可以**只按路径**拒绝，不需要解析 JSON body：

```
@plugin_rpc path /api/pluginManager /api/pluginManager/*
respond @plugin_rpc 403

@plugin_admin path /api/admin/plugins /api/admin/plugins/*
# 只允许管理员身份；普通用户一律 403
```

Caddy 示例（伪配置，具体 forward_auth 归 #34）：

```caddyfile
@plugin_rpc path /api/pluginManager /api/pluginManager/*
respond @plugin_rpc 403

@plugin_admin path /api/admin/plugins /api/admin/plugins/*
handle @plugin_admin {
  # 管理员 SSO / IP allowlist / mTLS 之后才反代
  reverse_proxy 127.0.0.1:9000
}
```

要点：

- 拦整个 `/api/pluginManager/*`，不要只拦 `setPluginEnabled`。`listPlugins`/`listBundles` 也会泄露插件清单和状态；普通用户不需要。
- 同时拦 `/api/admin/plugins/*`，不要只靠“页面不显示”。普通用户可以直接 `fetch()` 这个路径。
- 方法维度：所有 unary 都是 POST；按路径拦已经覆盖。若未来有 GET 的只读端点，再按方法细分。
- WebSocket `/api/remote.mux` 不承载 pluginManager 的 unary 调用；不需要为了这个功能拦 mux，但如果要全面限制非 owner 事件流，另说。
- 网关拒绝要写审计（见 §7），否则“谁尝试过”没有记录。

### 6.3 隐藏原生 Plugins 页：受支持路径做不到

`@deepseek-ai/dsh-official-bundles/src/plugin-manager.ts:8-18` 的 `PROTECTED_PLUGINS` 包含：

```ts
'@deepseek-ai/dsh-client-ui-settings-plugin-inventory',
'@deepseek-ai/dsh-client-ui-plugin-manager',
```

`listPlugins()` 对 `PROTECTED_PLUGINS.has(entry.moduleName)` 直接返回 `readOnlyReason:'management-required'`（`@deepseek-ai/dsh-plugin-manager/src/index.ts:475-491`）；`setPluginEnabled` 遇到 `readOnlyReason` 抛 `management-required`（`index.ts:933`）；admin API 映射为 409。**[已核实]**

页面注册在 `@deepseek-ai/dsh-client-ui-plugin-manager/src/client/index.ts:106-174`：`ctx.remoteAccess.whenAccess('pluginManager/listBundles', function* () { ... 注册 sidebar/main panel ... })`。owner 永远有 access，所以：

- **不能用受支持的 `setPluginEnabled` 关掉它**；会得到 409。
- **网关 403 不会让它消失**：access 判定仍在客户端，页面会注册，然后它的 API 调用失败（可能显示错误页/空列表，取决于客户端对网络错误的处理；需实测）。**[推断 / 未证实]**
- 想真正隐藏，只有：
  1. **自定义客户端 bundle**：复制/替换 `dsh-web-app`，去掉 `ui-plugin-manager` 行；升级要跟；这是产品级 fork。
  2. **启动渲染时绕过 manager 保护**：直接在 `cordis.patch.yml` 写 `{id:'ui-plugin-manager', disabled:true}`。loader 会照做，但 manager 的保护被绕过；页面提供的 `pluginChanges`/`pluginNavigation` 服务会消失，依赖它们的 UI 可能报错。需要逐个检查依赖（未做）。**[推断 / 未证实]**
  3. **改 DSH 客户端**：按管理员身份/claim 决定是否注册页面；核心改动，超出 v1。
- 只读的 Settings 插件清单（`ui-settings-plugin-inventory`）也是 protected；如果要求普通用户完全看不到插件信息，同样要改 bundle/核心。**[已核实]**

建议在 #28 里把验收写成“普通用户**不能通过任何 UI/RPC 改插件**”，而不是“Plugins 页必须消失”；如果产品坚持“消失”，就必须批准上述 1/2/3 之一，并承担升级/依赖风险。**[推断]**

### 6.4 防直接 RPC 与网络边界

仅有网关路径规则还不够：

- 如果用户能直接访问 DSH 的监听端口（绕过 Caddy），他可以用自己的 owner cookie 直接 POST `/api/pluginManager/setPluginEnabled`；网关规则完全不生效。**[已核实 / 推断]**
- 因此：DSH 只能监听容器内部/回环，宿主只发布 Caddy 的 80/443；每用户实例在独立网络命名空间，用户网络不能直达其他实例，也不能直达自己的 DSH 端口。**[推断，归 #25/#30]**
- 如果用户能拿到 shell/容器 exec/卷写权限，他可以直接改 profile、读 `DSH_PLUGIN_ADMIN_TOKEN`、重启进程；这时任何应用层拒绝都没意义。威胁模型必须明确“用户只有浏览器”。**[推断]**
- Admin token：
  - 每实例独立 token 比全实例共享更安全；共享 token 泄露一个就全泄。
  - token 只放在实例环境/secret，不进入客户端 bundle、不写日志。
  - 网关对 `/api/admin/*` 做管理员认证 + 限速；admin API 自身再用 token 做第二道。
  - admin API 是 exact route，非 owner 直接 403；普通用户即使猜到 token，没有 owner 会话也进不去。但每用户实例里用户就是 owner，所以 token 仍是关键秘密。**[已核实]**

### 6.5 验收问题“普通用户为何无法绕过”的标准答法

1. 普通用户浏览器能到达的只有 Caddy；Caddy 对 `/api/pluginManager/*` 和 `/api/admin/plugins/*` 直接 403（管理员身份除外）。
2. 普通用户拿不到 `DSH_PLUGIN_ADMIN_TOKEN`；即使拿到，admin API 还要求 owner 会话，而他的 owner 会话只在自己的实例内，且网关不路由 admin 路径。
3. 他不能直接访问 DSH 端口（网络策略/容器边界），所以不能绕过 Caddy 直接调 RPC。
4. 原生 Plugins 页要么不可用（每个调用都 403），要么在自定义客户端中不注册；仅“隐藏”不是安全边界。
5. 如果他拥有 shell/卷写权限，上述都不成立——这是威胁模型外，需 OS/容器权限另行限制。

## 7. 审计

### 7.1 现有实例级审计

`plugins/dsh-plugin-admin/src/audit.js`：

- 默认 `$DSH_HOME/logs/plugin-admin-audit-<UTC date>.jsonl`；目录 0700、文件 0600；串行 append（`audit.js:17-27,66-89`）。
- 字段：`time`、`event:'toggle'`、`route`、`entryId`、`from`、`to`、`changed`、`application`、`restartReason`、`result`（`application==='failed'||'cancelled'` 记 failed，其余 accepted）、`actor=sha256(token).slice(0,16)`（`audit.js:30-57`）。
- 只记录**被接受的请求**（包括 native 返回 `failed` 的 toggle）；400/401/404/409/500/503 不写。
- 审计写失败只 `console.error`，不改变 HTTP 结果（`admin-api.js:209-219`）。

缺口：

- 没有 **request id / op id**，无法把中央操作和实例记录一一对上。
- 没有 **人类管理员身份**；`actor` 是 admin token 的哈希，所有实例共用一个 token 时完全一样。
- 没有 **instance id**；只能靠日志文件所在实例推断。
- 没有 **拒绝记录**；普通用户的越权尝试、无效 token、只读行 409 都不留痕。
- 审计是本地文件；能进容器/卷的人可以改/删。

### 7.2 中央审计

中央控制面应是权威审计源，至少两张表（或一个 append-only 事件流）：

- `plugin_policy_op`：op id、管理员身份/角色、来源 IP/UA、before/after、revision、request id、开始/结束、总实例数、成功/待重启/失败/不可达计数。
- `plugin_policy_target`：op id、instance id、尝试次数、HTTP 状态、`application`、`restartReason`、`error.code`、观察到的 `enabled`、耗时。
- 网关拒绝日志：谁在什么时间尝试了 `/api/pluginManager/*` 或 `/api/admin/*`，返回 401/403；与管理员操作日志分开存。

关联：

- 中央生成 `X-Request-Id`，随 fan-out 请求发到实例；**当前 admin 插件不记录这个头**，所以实例日志暂时无法自动关联。要么给插件加一行（把 request id 写进 audit record），要么中央只按“时间 + entryId + instance”近似关联。前者是推荐的小改动，但属于产品代码，本文不实现。**[已核实 gap / 推断]**
- 如果走 sidecar/agent（§4.2 B），agent 可以记录 request id、instance id、目标 URL、响应摘要，补上实例侧缺口，不需要改 DSH 插件。**[推断]**

保留与防篡改：

- 中央审计 append-only/不可变存储；实例 JSONL 作为辅助证据，定期 ship 到中央。
- 不记录 token 明文；只记录哈希前缀或 key id。
- 明确保留期、管理员操作可追溯期、普通用户越权尝试的保留期（归 #28）。
- 审计失败不能阻塞管理（现有语义），但中央必须告警“实例审计缺口”，不能静默。

## 8. 状态机

### 8.1 操作级状态

```mermaid
stateDiagram-v2
  [*] --> pending: 管理员提交，policy revision 落库
  pending --> dispatching: 解析出至少一个运行中实例
  pending --> pending_restart: 无运行实例，全部延后到启动
  pending --> cancelled: dispatch 前取消
  dispatching --> committed: 全部 applied
  dispatching --> pending_restart: 无失败，且至少一个 restart_required
  dispatching --> partial: 至少一个成功 + 至少一个失败/冲突/不可达
  dispatching --> failed: 零成功
  partial --> dispatching: 重试失败项（同一 revision）
  pending_restart --> committed: 实例重启后回报 applied
  dispatching --> rolling_back: 管理员回滚
  partial --> rolling_back: 管理员回滚
  pending_restart --> rolling_back: 管理员回滚
  committed --> rolling_back: 管理员回滚
  rolling_back --> rolled_back: 全部回到 before
  rolling_back --> rollback_partial: 有实例不可达/失败
  dispatching --> superseded: 新 revision 取代
  partial --> superseded: 新 revision 取代
```

终态：`committed`、`failed`、`cancelled`、`rolled_back`、`rollback_partial`、`superseded`。`pending_restart` 是准终态：不再自动重试，但实例重启并回报后要转 `committed`。`partial` 不是终态，必须继续重试或由管理员回滚/接受。

转移表（关键行）：

| From | 事件 | To | 副作用 |
|---|---|---|---|
| `pending` | 开始 fan-out，且有运行中实例 | `dispatching` | 写 target 行（pending） |
| `pending` | 无运行中实例 | `pending_restart` | 全部标 `deferred_to_boot`；下次启动渲染 |
| `dispatching` | 所有 target ∈ {applied} | `committed` | 写 finished_at，审计 |
| `dispatching` | 所有 target ∈ {applied,restart_required} 且至少一个 restart | `pending_restart` | 审计“待重启实例” |
| `dispatching` | 至少一个成功，至少一个失败/冲突/不可达 | `partial` | 审计失败明细，启动重试计时器 |
| `dispatching` | 有 target 且零成功 | `failed` | 审计，告警 |
| `partial` | 重试后全部成功 | `committed`/`pending_restart` | 更新 attempts |
| `pending_restart` | 实例心跳报告 desired 已生效 | `committed` | 清 pending 标记 |
| 任意非终态 | 管理员回滚 | `rolling_back` | 新建补偿 op，policy 改回 before |
| `rolling_back` | 全部回到 before | `rolled_back` | 审计 |
| `rolling_back` | 有实例不可达 | `rollback_partial` | 告警；下次启动仍按 before 渲染 |
| 任意非终态 | 新 revision | `superseded` | 停止旧 op，新 op 负责收敛 |

### 8.2 实例级状态

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> in_flight
  in_flight --> applied
  in_flight --> restart_required
  in_flight --> conflict
  in_flight --> failed
  in_flight --> not_found
  in_flight --> not_applicable
  in_flight --> unauthorized
  in_flight --> unknown: 超时/网络错误
  unknown --> applied: GET 重查 = desired
  unknown --> in_flight: 重试
  unknown --> unreachable: GET 也失败
```

| 状态 | 判定 | 可重试 | 计入成功 |
|---|---|---|---|
| `applied` | HTTP 200，`application='applied'`，且 GET 实际值=desired | 否 | 是 |
| `restart_required` | HTTP 200，`application='restart-required'` | 否（等重启） | 否（待重启） |
| `conflict` | HTTP 200 `overridden`，或 GET 实际值≠desired 且写入成功 | 人工排查 | 否 |
| `failed` | HTTP 200 `failed`，或 5xx 重试后仍失败 | 有界 | 否 |
| `not_found` | 404 `unknown-entry` 且刷新 inventory 后仍无 | 否 | 否 |
| `not_applicable` | 409 `management-required`/`unaddressable` | 否 | 否 |
| `unauthorized` | 401/503（token/owner 配置问题） | 配置修复后 | 否 |
| `unknown` | 超时/网络错误，尚未 GET 重查 | 是 | 否 |
| `unreachable` | 多次重试 + GET 都失败 | 由后台继续 | 否 |

### 8.3 不变量

1. 每个 op 有且只有一个 policy revision；policy 行在 dispatch 前已持久化。
2. 任何 target 标 `applied` 前，必须有 2xx 且 `application ∈ {applied}`，并有一次 GET 观察到 `enabled == desired`；`restart_required` 只表示“已保存”，不表示“已生效”。
3. `overridden` 永远不算成功。
4. 同一 `(profile_template, patch_id)` 同时只有一个非终态 op；新 revision 必须让旧 op 进入 `superseded`。
5. 每个非终态 target 最终要么进入终态，要么留在 `unknown`/`unreachable` 并被后台继续跟踪；不允许静默丢失。
6. 回滚成功必须同时满足：policy 已回到 before，且所有可达 target 的 GET 实际值=before；不可达 target 明确标 `rollback_partial`。
7. 审计记录在状态转移前/后写入；审计失败不回滚状态，但必须产生告警。

## 9. 验收用例

以下用例按“每用户独立实例 + 中央控制面 + 网关”写；具体拓扑由 #25 定，但断言应保持。

| ID | 场景 | 操作 | 期望 |
|---|---|---|---|
| F1 | 所有实例可达、HMR 开启 | 管理员禁用插件 X | 每个实例 200 `applied`；op `committed`；GET 全部 `enabled=false`；中央审计 N+1 条；无实例重启 |
| F2 | 一个实例 HMR 关闭 | 禁用 X | 该实例 200 `restart-required`/`no-hmr`；op `pending_restart`；其余实例已生效；重启该实例后 GET=false，op 转 `committed` |
| F3 | 一个实例不可达 | 禁用 X | 可达实例生效；不可达记 `unreachable`；op `partial`；该实例下次启动前渲染 policy，启动后 GET=false；心跳后 op 转 `committed` |
| F4 | 请求超时但实例已应用 | 禁用 X，实例响应丢失 | 中央记 `unknown` → GET 重查=false；target `applied`；若先重试，实例返回 200 `changed:false` 且不产生新 override；以 GET 为准 |
| F5 | 重试幂等 | 同一 op 对同一实例重发禁用 | 第二次 200 `changed:false`，`applied`；patch 不新增重复行；实例审计会多一条 `changed:false` 的 accepted 记录（当前没有“去重”语义） |
| F6 | 只读行 | 禁用 `ui-plugin-manager` | 该行存在但 `management-required` → 409；target `not_applicable`；op `partial`/`failed`（取决于是否还有其他目标）；不重试 |
| F7 | 行不存在 | 禁用已移除的 entry | 404 `unknown-entry`；刷新 inventory 仍无 → `not_found`；告警；不重试 |
| F8 | 部分成功后回滚 | 禁用 X：A 成功、B 不可达；管理员回滚 | 新建补偿 op；A 重新启用成功；B `rollback_partial`；policy 回到 enabled；B 下次启动渲染为 enabled；op `rollback_partial` |
| F9 | 并发管理员 | 两个管理员同时把 X 设为相反值 | 同一 entry 串行；后到者 CAS 失败（409 stale）或排队；最终 policy revision 唯一；不出现 A 实例开、B 实例关的交叉写；审计两条意图 |
| F10 | 控制面崩溃 | fan-out 中控制面被杀 | 重启后扫描 `pending`/`dispatching`；按 policy 幂等重发；已应用实例 `changed:false`；op 最终到终态；无重复 policy revision |
| F11 | 普通用户直接调 RPC | 用户在自己浏览器 `POST /api/pluginManager/setPluginEnabled` | 网关 403；DSH 未收到请求；网关审计记拒绝；用户插件状态不变 |
| F12 | 普通用户调 admin API | `POST /api/admin/plugins/toggle`，带自己的 owner cookie、无 token | 网关对非管理员 403（或管理员路径不可达）；即使到达 DSH，无 token → 401；不产生 toggle 审计 |
| F13 | 管理员 token 配错 | 实例 A token 少于 32 字符 | A 返回 503 `admin-token-unconfigured`；target `unauthorized`；不重试；告警；其他实例不受影响/或整体失败，按策略 |
| F14 | 实例启动渲染 | 实例停机期间 policy 改为 disabled；启动 | 启动前渲染 `cordis.patch.yml`；DSH ready 后 GET=false；不依赖 admin API 成功；启动后 target 从 `unreachable` 转 `applied` |
| F15 | seed/镜像升级 | 升级镜像后重启 | policy 行保留/重新渲染；bundle 默认变化不导致状态回 seed；orphan 行告警；用户 patch 其他行保留 |
| F16 | 审计写失败 | 实例 audit 目录不可写 | toggle 仍 200；中央审计有记录；实例审计缺口告警；不回滚 |
| F17 | 原生页可见性 | 普通用户打开 UI | 若未做自定义客户端：页面可能仍出现但所有 pluginManager 调用 403；若做了隐藏：页面不存在。两种都要求“不能改插件”，不能把“页面消失”当唯一断言 |

## 10. 推荐方案（供 #26/#25/#34 取舍）

在“每用户独立 DSH 运行时”前提下，机制上最稳的组合是：

1. **每用户独立 `DSH_HOME` + 独立可写 profile**，从同一 seed/模板复制；bundle 包可共享只读，profile 目录不可共享。
2. **中央 Postgres policy 表是唯一期望状态**；每次实例启动前渲染该 profile 的 `cordis.patch.yml`，不再依赖实例上次写下的状态。
3. **即时 fan-out 走 admin API**，由实例内 sidecar/agent 持有 owner 会话；控制面只持有 agent 的 mTLS 身份，不集中保存所有实例的 owner cookie。没有 sidecar 时退化为控制面持有 launch token（爆炸半径更大）。
4. **网关按路径拒绝普通用户** `/api/pluginManager/*` 与 `/api/admin/plugins/*`；DSH 只监听内部网络；用户只有浏览器，没有 shell/卷权限。
5. **状态机显式区分 `applied` / `restart_required` / `partial` / `unreachable` / `rollback_partial`**；超时先查再判，重试幂等；回滚是补偿 + policy 回写，不是事务。
6. **中央审计为准**，实例 JSONL 为辅；记录人类管理员、op id、每实例结果、失败明细、网关拒绝；给 admin 插件补 request id 关联（小改动，另行排期）。
7. **原生 Plugins 页的“隐藏”不要写进 v1 承诺**，除非批准自定义客户端 bundle 或改核心；v1 承诺“普通用户不能通过 UI/RPC 改插件”即可。

## 11. 未决 / needs-info

以下问题需要维护者或对应票回答，本文不替它们拍板：

1. **#26 产品语义**：全局开关是即时生效还是下次启动生效？部分失败默认自动回滚，还是保留并重试/标记？用户是否应该看到“某插件被管理员禁用”和“需要重启”？是否允许按用户/组例外？
2. **#25 拓扑**：每用户容器还是独立进程？控制面能否访问各实例的文件系统/卷？是否所有实例共用只读 bundle 包？实例是否有唯一 hostname（cookie 隔离）？
3. **#34 管理员身份与凭据**：管理员如何登录（SSO/forward_auth）？每实例 owner 会话由谁持有、怎么轮换？是否接受 sidecar/agent？admin token 每实例独立还是共享？
4. **原生页**：产品是否要求“普通用户完全看不到 Plugins 页”，还是“看得到但改不了”？若要求消失，是否批准自定义 `dsh-web-app` bundle 或启动时绕过 `PROTECTED_PLUGINS`？后者会移除 `pluginChanges`/`pluginNavigation`，依赖方未验证。
5. **policy 键稳定性**：`patch_id` 在 bundle 升级/重命名时是否稳定？orphan policy 是删除、告警，还是阻止升级？
6. **HMR 保证**：v2 启动器是否始终提供 `profileContext` 并启用 HMR？如果某些实例关闭 HMR，产品能否接受“重启后生效”？
7. **审计**：中央审计保留多久？谁可读？是否记录普通用户越权尝试（可能含 IP/UA）？是否给 admin 插件加 request id（需要改插件）？
8. **威胁模型**：普通用户是否只有浏览器？是否可能拿到容器 shell、卷写权限、Docker socket？如果是，应用层拒绝不成立，需要 OS/容器隔离。
9. **bundle 级开关**：v1 只做 row 级；如果以后要全局禁用整个 bundle，需要新的 admin API 端点和 policy 维度（bundle 名），不能复用当前 row 级契约。
10. **规模/超时**：100+ 实例时 fan-out 总超时、并发池、控制面 HA、失败重试队列；这些需要 #28 定具体 SLO。

## 12. 来源

### 12.1 DSH 安装源码（0.2.2-rc.5）

- `@deepseek-ai/dsh/src/profile-boot.ts:73-75,81-85,194-200,211-235,326-335`：profile 位置、`cordis.yml` 重写、补丁层顺序、`ProfileContext`。
- `@deepseek-ai/dsh-plugin-manager/src/patch.ts:25-78`：`writePluginEnabled()` 的 override 合并/删除/原子写。
- `@deepseek-ai/dsh-plugin-manager/src/index.ts:475-491`：`listPlugins()` 的 `patchId`/`readOnlyReason`。
- `@deepseek-ai/dsh-plugin-manager/src/index.ts:928-939`：`setPluginEnabled()`。
- `@deepseek-ai/dsh-plugin-manager/src/index.ts:1312-1316,1349-1359,1361-1415`：`configure()`、`reload()`、`change()`/文件锁。
- `@deepseek-ai/dsh-plugin-manager/src/types.ts:170-195,408-455`：`ChangeResult`、`PluginOperation`、事件语义。
- `@deepseek-ai/dsh-plugin-manager/README.md`：profile 级、HMR/重启、写锁、失败行为。
- `@deepseek-ai/dsh-hmr/README.md`：`runExclusive`、watch 文件、失败不回滚、`package-moved`。
- `@deepseek-ai/dsh-client-connection/README.md`：launch token、owner browser Peer、cookie 签名密钥、30 天 cookie。
- `@deepseek-ai/dsh-client-connection/src/rpc-host.ts:215-223,304-349,361-370`：exact route 仅 owner、unary endpoint 来自 pathname、body 信封。
- `@deepseek-ai/dsh-api-gateway/README.md`：`/api` 与 `/api/remote.mux`、owner 跳过 remoteAccess、非 owner decide。
- `@deepseek-ai/dsh-api-remote-access/README.md`：owner 从不检查、非 owner 的 role/policy、exact Fetch route 是例外。
- `@deepseek-ai/dsh-official-bundles/src/plugin-manager.ts:8-18`：`PROTECTED_PLUGINS` 列表。
- `@deepseek-ai/dsh-official-bundles/README.zh.md:40`：protected 的用途说明。
- `@deepseek-ai/dsh-client-ui-plugin-manager/src/client/index.ts:86,106-174`：页面注册与 `whenAccess('pluginManager/listBundles')`。
- `@deepseek-ai/dsh-base/cordis.patch.yml:20-22,28-32`：`plugin-manager`/`hmr` 的 profileContext 条件与 HMR root。
- `@deepseek-ai/dsh-web-app/cordis.patch.yml:338-342,344-347,466-470`：`ui-plugin-manager`、只读 Settings 插件清单、`ui-settings-plugins`。

### 12.2 仓库文件

- `plugins/dsh-plugin-admin/index.js:14-34`：两条 exact Fetch route 的注册。
- `plugins/dsh-plugin-admin/src/admin-api.js:7-10,38-50,161-184,221-308`：路径、token 策略、list/toggle、响应。
- `plugins/dsh-plugin-admin/src/audit.js:17-27,30-57,66-89`：审计路径、actor 哈希、记录形状、串行写。
- `plugins/dsh-plugin-admin/README.md`：单行 only、profile-wide、不调 bundle/install/remove。
- `docs/specs/v1-intranet-server.md:1735-1775`：v1 全局启停、原生页、管理 API、HMR/重启语义。
- `docs/runbooks/plugin-admin-production.md`：v1 单容器、token、seed 刷新保留用户 patch、审计本地。
- `docs/acceptance/plugin-admin-t6.md`：既有 admin API 验收基线（本文 F 系列在此基础上扩展多实例语义）。

### 12.3 票

- [#33 插件全局开关的 fan-out 机制](https://github.com/Ar1-s/dsh_dev/issues/33)
- [#26 插件全局开关的产品语义](https://github.com/Ar1-s/dsh_dev/issues/26)
- [#25 多用户隔离拓扑](https://github.com/Ar1-s/dsh_dev/issues/25)
- [#34 DSH rc.5 认证/注入点](https://github.com/Ar1-s/dsh_dev/issues/34)
- [#28 合拢 v2 多用户规格与验收清单](https://github.com/Ar1-s/dsh_dev/issues/28)
- [#22 map：DSH 内网服务器 v2](https://github.com/Ar1-s/dsh_dev/issues/22)
