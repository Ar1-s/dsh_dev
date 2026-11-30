# DSH 0.2.2-rc.5 的认证、会话、工作区与插件接缝（研究笔记）

> 票：#34「摸清 DSH 0.2.2-rc.5 的认证、会话、工作区与插件可注入点」 · map #22
> 研究日期：2026-11-30 · 目标：本机安装的 DeepSeek Harness **0.2.2-rc.5**（desktop runtime，构建 commit `3f85d88`）
> 范围：只回答「哪些接缝可用、边界在哪、升级时哪里会碎」，不写产品实现，不改 main。
> 标记：**[源码]** 来自 rc.5 安装包反编译出的 src；**[实测]** 对本机 127.0.0.1:50767 的实测；**[推断]** 由前两者推出；**[needs-info]** 需要环境/外部决策才能定。

## TL;DR

- **启动 token 不能固定。** `processLaunchToken()` 每进程随机生成 32 字节，只存在内存 `WeakMap` 里，没有 env / flag / config 入口（`dsh-client-connection/src/browser-auth.ts:24,63-69`）。能固定的是**签名密钥**：首次启动写入 `$DSH_HOME/.credentials.yaml` 的 `client-connection/browser-session` 记录，之后一直复用。
- **网关可以代用户注入 cookie，而且不需要 DSH 配合。** cookie 是 `v1.<base64url(JSON)>.<base64url(HMAC-SHA256(secret, body))>`，只绑定 Host authority 与有效期；拿到 `.credentials.yaml` 里的 32 字节 secret 就能离线签。本机实测：伪造 cookie 后 `GET /` 返回 200，`POST /api/pluginManager/listPlugins` 返回 200，WebSocket `/api/remote.mux` 返回 101（§2.4）。
- **rc.5 没有「普通用户」这个身份。** 所有有效浏览器 cookie 都映射到同一个 `principal.kind: 'owner'` Peer（`rpc-host.ts:94,129-137`），owner 在 `remote-access` 里无条件 ALLOW（`dsh-api-remote-access/src/index.ts:199-222`）。因此「按用户拒绝插件管理」在单进程内做不到；真正的隔离单位是**每用户一个 DSH_HOME + 一个进程**。
- **单源前缀反代可行，但必须剥前缀。** 静态 fallback 把**原始请求 pathname** 直接 `join` 到 dist 根（`dsh-host-frontend-static/src/index.ts:98`）：代理若不剥掉 `/ui`，`/ui/assets/...` 会解析成 `<dist>/ui/assets/...` 并 404；剥掉后，`<base href="./">` + 相对 URL + 相对 WebSocket 路径都能工作（实测 §4.3）。Host/Origin 栅栏与 WebSocket upgrade 是另外两个必须处理的点。
- **原生插件管理 RPC 是 owner 直通，没有 admin token。** `POST /api/pluginManager/<method>` 只要 owner cookie；仓库里的 `dsh-plugin-admin` 额外要求 `X-Admin-Token`，但原生路径不经过它，所以**任何 owner 都能绕过 admin 插件直接 `setPluginEnabled` / `installBundle` / `removeBundle`**（§5）。
- **未认证的 `/plugins/events` 会泄露完整客户端模块图。** 该 SSE 路由直接注册在 webServer 上，不检查 cookie/Host/Origin，实测无 cookie 返回 200，内容含 release 版本/commit、全部插件 id、bundle URL 与 rev（§4.2）。它不泄露会话内容，但泄露已安装插件清单。
- **管理端「只挂 workspace」在数据面上可行，在 API 面上不够。** DSH 的 sessions / storages / attachments / credentials 全在 DSH_HOME，默认不在 workspace；但 `workspaceFiles.read/readBytes/stat` **允许 workspace 外的绝对路径**（`dsh-api-workspace-files/src/index.ts:6-12,241,462-466`）。管理端若直接转发这些方法，等于开放整台主机；必须自己做 realpath/符号链接/根目录 allowlist。
- **升级最易碎的是「没有公开契约的接缝」**：cookie `v1` 格式、credential record key、`/api/pluginManager/*`、exact fetch route 的 `/api`+owner 约束、静态 fallback 的 path join、`<base href>` 注入、`/api/remote.mux`、session v4、workspace domain v2、`/plugins/events`。这些都不在公开 API 里，rc.5 的行号也会随构建变化（§7）。

## 0. 证据口径与版本

### 0.1 版本

安装目录：`C:\Users\s0364\AppData\Local\Programs\DeepSeek Harness\resources`。

| 证据 | 值 |
|---|---|
| `app.asar` 大小 | 209,083,008 bytes |
| 抽取出的 `dsh/package.json` | `@deepseek-ai/dsh-desktop-runtime` **0.2.2-rc.5**，无 `gitHead` |
| 运行中 `/plugins/events` 的 `release` | `{"version":"0.2.2-rc.5","commit":"3f85d88"}` |
| 运行中 GUI | `http://127.0.0.1:50767` |

> **[needs-info] 构建号差异**：既有笔记 [dsh-auth-modes](../../dsh-auth-modes/research/dsh-auth-modes.md) 记录公开 tag `dsh-v0.2.2-rc.5` 的 commit 是 `9c2670d3`，而本机 desktop runtime 自报 `3f85d88`。版本号一致，但构建来源/commit 不同；本文行号以**本机安装包**为准，不保证与公开 tag 逐行相同。

### 0.2 源码路径与行号

本文所有源码引用都相对安装包内：

`dsh/node_modules/@deepseek-ai/<package>/src/...`

抽取目录：`D:\dsh_dev\.cache\app-asar-rc5b`。原始 `asar-tool.mjs` 的 content base 算错 4 字节（从文件尾部截断、行号偏移），已用修正版 `asar-extract2.mjs` 重新抽取；若旧笔记的行号与本文差 1–2 行，属旧抽取偏移，结论不变。

monorepo 对应关系（便于升级时定位）：

| 安装包路径 | monorepo 路径 |
|---|---|
| `dsh-client-connection` | `packages/client/connection` |
| `dsh-host-webserver` | `packages/host/webserver` |
| `dsh-host-frontend-static` | `packages/host/frontend-static` |
| `dsh-api-gateway` | `packages/api/gateway` |
| `dsh-api-remote-access` | `packages/api/remote-access` |
| `dsh-plugin-manager` | `packages/plugin/manager` |
| `dsh-api-workspace-files` | `packages/api/workspace-files` |
| `dsh-session-persistence-jsonl` | `packages/session/persistence-jsonl` |
| `dsh-workspace` | `packages/workspace` |

## 1. 启动 token：为什么不能固定

### 1.1 生成与生命周期 [源码]

- `PROCESS_LAUNCH_TOKENS = new WeakMap<object, string>()`（`browser-auth.ts:24`）。
- `processLaunchToken(owner)` 第一次调用时 `randomBytes(32).toString('base64url')`，以 owner 对象为 key 存回 WeakMap；之后同一进程复用（`browser-auth.ts:63-69`）。
- `BrowserAuth` 构造时取该 token（`browser-auth.ts:215`）；`authenticatedUrl()` 只是把它拼成 `?token=`（`browser-auth.ts:246-250`）。

### 1.2 没有可配置入口 [源码]

`ConnectionConfig` 只有 `recovery`、`trustedHosts`、`cookieMaxAgeDays`、`maxRequestBodyBytes`（`dsh-client-connection/src/index.ts:98-119`）；CLI 的 web 参数只有 `--host/--port/--tls-cert/--tls-key/--public-url/--trusted-host/--no-open`（`dsh-web-app/src/startup.ts:59-106`）。没有 `token` / `launchToken` / `authDisabled` 之类的字段，也没有从 env 读取 token 的分支。

**结论**：token 是进程级、内存级、不可注入的；进程重启后旧 token 立即失效。要跨重启稳定登录，只能走**持久 cookie 签名密钥**这条路。

## 2. Cookie：签名密钥、格式、代注入

### 2.1 签名密钥在哪、什么格式

- 凭据文件默认 `<DSH_HOME>/.credentials.yaml`（`dsh-credentials-local/src/index.ts:61,88-94`）。
- `BrowserAuth.create()` 调 `initializeSecret()`：若 `client-connection/browser-session` 记录不存在，生成 32 字节随机 secret，写入 credential record：
  - `kind: 'grant'`
  - `payload: { version: 1, secret: '<base64url 32 bytes>' }`
  （`browser-auth.ts:182-199`）
- 已有记录会被复用；格式不对会直接抛错，不会静默重建（`browser-auth.ts:97-108`）。
- POSIX 下文件要求 0600；Windows 跳过 mode 检查（`dsh-credentials-local/src/index.ts:127-146`，注释明确 "Windows has no mode to inspect"）。本机 ACL 为 `SYSTEM / Administrators / S-0364` FullControl。

> **[needs-info] Windows 保护**：rc.5 在 Windows 上不验证 ACL，只依赖用户目录继承权限。若多用户共用同一 Windows 账号或目录 ACL 过宽，secret 可被同机其他进程读取。

### 2.2 cookie 的名字、属性、authority

- 名字：`dsh-auth-` + `base64url(sha256(authority))`（`browser-auth.ts:116-118`）。
- `authority` 由 `requestAudience(headers, secure)` 决定（`browser-auth.ts:78-88`）：
  - DSH 监听器是 **HTTP**：`url.host`，含非默认端口，如 `127.0.0.1:50767`；
  - DSH 监听器是 **HTTPS**：`url.origin`，如 `https://app.example`。
  - `secure` 只看 DSH 自己的 listener 协议，**不看 `X-Forwarded-Proto`，也不看 `--public-url`**。
- 属性：`Max-Age=<cookieMaxAgeDays*86400>; Path=/; Expires=...; HttpOnly; SameSite=Strict`；仅当 listener 是 TLS 时追加 `; Secure`（`browser-auth.ts:131-140`）。`cookieMaxAgeDays` 默认 **30 天**，自然数下限 1（`dsh-client-connection/src/index.ts:98-119`）。
- 没有 `Domain`，是 host-only cookie；没有 logout/服务端 session 列表。

**接缝含义**：如果 TLS 在反代终止、DSH 仍是 HTTP，cookie 的 authority 是 `app.example`（不带 scheme），且**不带 `Secure`**；浏览器会在 HTTP 请求里也发送它，公网/不可信内网段可被窃取。若公开入口是 HTTPS，应把 TLS 终止在 DSH 自身（`--tls-cert`），或让网关代签时自行补 `Secure`。如果把 TLS 挪到 DSH 自身，authority 变成 `https://app.example`，cookie 名字和 payload 都变，旧 cookie 全部失效。迁移 TLS 终止点 = 迁移登录态。

### 2.3 编码与校验

- `encodeCookie`：`v<version>.<base64url(JSON body)>.<base64url(HMAC-SHA256(secret, body))>`（`browser-auth.ts:146-149`）。
- v1 payload：`{version:1, authority, issuedAt, expiresAt}`；v2 多一个 `id`（API Peer）（`browser-auth.ts:176-180`）。
- 校验（`browser-auth.ts:371-382`）：
  1. 由请求 Host 算 authority，再由 authority 算 cookie 名；
  2. HMAC 验证；
  3. `payload.authority === authority`；
  4. `issuedAt <= now < expiresAt`；
  5. **`expiresAt - issuedAt <= maxAgeMilliseconds`** —— 手工签的 cookie 不能超过配置的 `cookieMaxAgeDays`。
- `isAuthenticated()` 只认 v1；v2 是 `/connect` 发给 API operator 的（`browser-auth.ts:356-369`）。

### 2.4 网关代注入：可执行步骤 [源码 + 实测]

前提：网关能读 `$DSH_HOME/.credentials.yaml`，且知道 DSH 实际看到的 Host authority。步骤如下（Node.js，secret 不落日志）：

```js
import { createHash, createHmac } from 'node:crypto'

const secret = Buffer.from(storedSecretBase64url, 'base64url') // 32 bytes
const authority = 'app.example'          // 必须等于 DSH 看到的 Host；HTTP 带端口，HTTPS 带 scheme
const ttlMs = 30 * 24 * 3600 * 1000      // 不得超过 cookieMaxAgeDays
const issuedAt = Date.now()
const body = Buffer.from(JSON.stringify({
  version: 1,
  authority,
  issuedAt,
  expiresAt: issuedAt + ttlMs,
})).toString('base64url')
const name = 'dsh-auth-' + createHash('sha256').update(authority).digest('base64url')
const value = 'v1.' + body + '.' + createHmac('sha256', secret).update(body).digest('base64url')
// Set-Cookie: name=value; Max-Age=...; Path=/; HttpOnly; SameSite=Strict [; Secure]
```

发请求时：

- `Host` 必须等于 `authority`（代理改写 Host 时尤其注意）；
- `Origin` 缺省可以；若带，必须与 Host 同 authority（`api-request-trust.ts:144-150,160-176`）；
- `sec-fetch-site: cross-site` 会被直接拒绝；
- API 请求还要 `content-type: application/json`。

**本机实测**（用上述算法签 `127.0.0.1:50767`，secret 从 `.credentials.yaml` 读取，脚本 `.cache/probe-cookie.mjs`）：

| 请求 | 结果 |
|---|---|
| `GET /` + 伪造 cookie | **200**，`text/html` 44,534 B，含 `<base href="./">` |
| `POST /api/pluginManager/listPlugins` + cookie | **200**，返回插件行 |
| `POST /api/pluginManager/listBundles` + cookie | **200**，628,021 B |
| `GET /api/remote.mux`（WebSocket upgrade）+ cookie | **101** |
| 同 cookie，`Host` 换成别的 authority | **401** |
| 同 cookie，`Origin: https://evil.example` | **403** |
| 无 cookie，`GET /` | **401** `dsh web authentication required...` |

**结论**：网关不需要模拟 token→cookie 的 303/302 流程，直接签 cookie 即可；token 流程只是给「第一次打开浏览器」用的。代注入的代价是网关持有等同 owner 的 secret，必须按最高敏感度保护。

### 2.5 撤销与轮换

- 没有 logout 路由；cookie 在 `expiresAt` 前一直有效。
- 删除 `.credentials.yaml` 里的 `client-connection/browser-session` 记录并重启 DSH，会生成新 secret，**所有旧 cookie 立即失效**；launch token 本来每次进程重启就换。
- 只重启 DSH 而不删记录：secret 不变，旧 cookie 仍然有效。
- `cookieMaxAgeDays` 只影响新签 cookie 的 Max-Age/expiresAt；不能缩短已签发 cookie 的服务端校验窗口（校验用 payload 里的 expiresAt，且受当前 maxAge 上限约束）。

## 3. 会话、工作区与 DSH_HOME 隔离

### 3.1 DSH_HOME 布局

- `DSH_HOME_DIR_NAME='.dsh'`；env `DSH_HOME`；优先级 **显式配置 > `$DSH_HOME` > `~/.dsh`**（`dsh-home-paths/src/index.ts:12,18,124-137`）。
- 本机 root：`C:\Users\s0364\.dsh`，实际目录：`sessions/`、`storages/`、`attachments/`、`todo-board/`、`profiles/`、`cache/`、`image-gen/`、`llm-deepseek/`、`dsh-runtimes/` 等。
- 会话：`<DSH_HOME>/sessions/<projectKey(cwd)>/<sessionId>/session.v4.jsonl.zstd`
  - `projectDir()` / `sessionDir()` / `logPath()`：`dsh-session-persistence-jsonl/src/format.ts:254-269,298-305`。
  - 本机实测：`C:\Users\s0364\.dsh\sessions\--D-dsh_dev--\<uuid>\session.v4.jsonl.zstd`（单文件约 280–400 KB）。
- 工作区注册表：`<DSH_HOME>/storages/workspace.json`，由 `storage-json` 持久化（`dsh-base/cordis.patch.yml:182-185`，root `dshHomePath('storages')`）。
  - 记录形状：`{path,title,sessionIds,createdAt,updatedAt}`（`dsh-workspace/src/spec.ts:24-30`）。
  - 域状态：`{initialized,defaultWorkspaceId,workspaceIds,archivedSessionIds,pinnedSessionIds,pendingMutation}`；domain 名 `workspace`，version 2（`spec.ts:57-65,76-84`）。
- 会话存储配置：`sessions` root = `dshHomePath('sessions')`（`dsh-base/cordis.patch.yml:138-141`）。
- 附件/待办/凭据也都在 DSH_HOME，不在 workspace：`attachments/`、`todo-board/board.json`、`.credentials.yaml`。

### 3.2 有没有「用户」维度？没有

- 本机 `.dsh/sessions` 下同一个 root 里按 cwd 分组：`--D-dsh_dev--`、`--D-bot_test--`、`--C-Users-s0364-Desktop-test--`、`--C-Users-s0364-Documents-...--` 等；**没有 user 字段/目录**。
- `workspace.json` 是 DSH_HOME 级的一个注册表，也没有 user 维度。
- 凭据、cookie secret、profile 都是 DSH_HOME 级。

### 3.3 每用户独立 DSH_HOME 是否足够？

**对「对话/工作区索引」是足够的**：sessions、storages、attachments、credentials、profiles 全部落在各自的 DSH_HOME 下；两个 DSH_HOME 不共享会话索引或 workspace registry。

**但对「工作区文件内容」不一定是**：

- workspace 记录只存绝对 `path`，不复制内容；两个用户若注册同一个目录，DSH 不会阻止。
- DSH 以启动它的 OS 账号读写；若两个用户共用一个 OS 账号，文件系统层面没有隔离。
- 单进程/DLL 内没有 per-user principal，cookie 是 owner；所以**不要用一个 DSH 进程服务多个用户**。
- 强隔离的充分条件：每用户独立 DSH_HOME + 独立进程/端口 + 独立 OS 账号（或容器）+ 独立 workspace 根；缺 OS 隔离时，agent 的 `workspaceFiles.read`/shell 仍可跨用户读。

### 3.4 会话导出到工作区？没有 [源码]

- `@deepseek-ai/dsh-session-log-export` 注册：
  - `GET/HEAD /api/session.export`（ZIP 下载）
  - `GET/HEAD /api/session.markdown`（Markdown）
  （`dsh-session-log-export/src/routes.ts:8,14`；注册处 `src/index.ts:80-114`）
- 客户端用 `anchor.download` 交给浏览器下载管理器（`src/client/controller.ts:40-48`），**不写工作区**。
- Web 的 `/export` 命令明确拒绝 path 参数（`src/index.ts:82-88`）。
- 实测/源码都没有「export session into workspace」能力。要落到工作区，只能由外部脚本读 DSH_HOME 的 session 文件再写。

## 4. Web 客户端、单源反代、PWA

### 4.1 客户端是否假定根路径？

**客户端本身是相对路径的，DSH 的服务端不是 prefix-aware。**

- index 注入 `<base href="./">`（`dsh-host-frontend-static/src/index.ts:163-164`）；前端 dist 的 HTML/CSS/JS/manifest 全部是 `./...` 相对 URL（`dsh-web-frontend/dist/index.html`、`manifest.webmanifest`）。
- 浏览器 API 调用：`dsh-client-connection/src/client/rpc.ts:48-56` 用 `api/<namespace>/<method>` 相对 URL；`socket.ts:61` 用 `document.baseURI`；`stream-client.ts:507` 用 `new URL('api/remote.mux', document.baseURI)`。
- 但静态 fallback **直接拿原始 pathname join distRoot**：
  `const target = resolve(normalize(join(distRoot, decodeURIComponent(new URL(request.url).pathname))))`（`dsh-host-frontend-static/src/index.ts:98`）。
  若代理把 `/ui/assets/x.js` 原样转发，DSH 找的是 `<dist>/ui/assets/x.js` → **404**。所以 prefix 必须由代理剥掉，DSH 永远看到 `/`、`/assets/...`、`/api/...`。

### 4.2 关键路径

| 路径 | 方法 | 认证 | 行为/备注 |
|---|---|---|---|
| `/` | GET | 需要 cookie，或 `?token=` 换 cookie | `authorizeIndex`；invalid → 401；有效 cookie → index；token 仅接受 `GET /` 且恰好一个 token |
| `/?token=<launchToken>` | GET | token | 303 `Location: ./`，`Set-Cookie`，`cache-control: no-store`，`referrer-policy: no-referrer`（`browser-auth.ts:263-305`） |
| `/connect?token=...` | GET | token | 302 到 `./api/remote.mux`；给 API operator 发 v2 cookie（`browser-auth.ts:339-346`） |
| `/api/*` | any | owner cookie 或 v2 API cookie | prefix route；先 `admit`，401/403；再 waterfall（`dsh-client-connection/src/index.ts:141-165`） |
| `/api/<namespace>/<method>` | POST | owner/API | RPC envelope；实测 `/api/pluginManager/listPlugins` |
| `/api/remote.mux` | WebSocket upgrade | cookie | 只有 exact upgrade 注册；未认证 401；实测 101（`dsh-api-gateway/src/index.ts:274,309`） |
| `/api/plugin-manager/detail-file` | GET | owner | bundle 图片；`DETAIL_FILE_PATH`（`dsh-plugin-manager/src/index.ts:92,396-400`） |
| `/plugins/events` | GET/HEAD | **无** | 未认证 SSE，返回完整 client module graph（`dsh-client-hmr/src/index.ts:158-207`） |
| `/manifest.webmanifest` | GET | **无** | 200 `application/manifest+json`；静态非 index 资源公开 |
| `/assets/*`、icons、favicon | GET | **无** | 200；`cache-control: no-cache` + weak ETag |
| `/plugins/` | GET | — | 404（不是 HTTP 页面路由） |

> 静态非 index 文件的规则：每个文件都带 weak ETag + `cache-control: no-cache`；`If-None-Match` 命中 304；index 走认证，且没有显式 cache header（`dsh-host-frontend-static/src/index.ts:93-126`）。

### 4.3 单源前缀反代实测

测试拓扑：DSH `127.0.0.1:50767`；代理 `127.0.0.1:50999`；代理把 `/ui` 前缀剥掉，注入按 upstream authority 签的 cookie，Host 设为 upstream，Origin 可改写/保留（脚本 `.cache/proxy-test.mjs`）。

| 请求（经代理） | 结果 |
|---|---|
| `GET /ui/` | **200**，44,534 B，`<base href="./">` |
| `GET /ui/assets/index-Ciz7DZxv.js` | **200**，`text/javascript`，`cache-control: no-cache` |
| `POST /ui/api/pluginManager/listPlugins`（Origin 改写为 upstream） | **200** |
| 同上，Origin 保留为代理自己的 `http://127.0.0.1:50999` | **403**（与 Host authority 不匹配） |
| `WS /ui/api/remote.mux` | **101**（upgrade 被代理） |
| `GET /ui/` 不剥前缀（直接对 DSH） | **404** |
| `POST /ui/api/...` 不剥前缀 | **405**（落到静态 fallback） |

**可行条件（缺一不可）**：

1. 代理剥掉公开前缀，DSH 看到根路径。
2. Host 有两种策略：
   - **推荐：保留公开 Host**，加 `--trusted-host app.example`（非回环时必需），`--public-url https://app.example/ui/` 只负责打印/公告；DSH 自己签 `app.example` 的 cookie，网关不用碰 secret。
   - **或：改写 Host 为 upstream**，由网关按 upstream authority 签 cookie；此时浏览器 Origin 必须改写成 upstream（或删掉 Origin），否则 403。实测走的是这条。
3. cookie 的 authority 必须与 DSH 看到的 Host 完全一致；换端口/换 Host/TLS 终止点都会换 cookie 名。
4. WebSocket upgrade 必须转发（`/api/remote.mux`），不能只做普通 HTTP 反代。
5. `?token=` 登录链接要能被代理按同一前缀剥掉；DSH 只接受 `GET /` 上的 token，且 303 的 `Location: ./` 会回到公开前缀根。
6. SSE/WS 不能被缓冲；`/plugins/events` 若不想公开，在代理层单独 deny。

> **[推断] 推荐路径的风险更低**：保留 Host 时 DSH 自己发 cookie、自己校验 authority，网关只做路由；不需要把签名 secret 交给 Caddy/nginx。代价是必须维护 `--trusted-host` 与公开 URL 一致。改写 Host 的路径需要网关持有 secret，等于把 owner 伪造能力放进代理配置。

### 4.4 PWA / Service Worker / 缓存

- dist 里有 `manifest.webmanifest`：`name: "DeepSeek Harness"`、`short_name: "DSH"`、`start_url: "./"`、`scope: "./"`、`display: standalone`，图标 `icon-192.png`、`icon-512.png`、`icon-maskable-512.png`，全部相对路径。
- **dist 里没有 service worker 文件**；在 `dsh-client-modules/src` 中 grep `serviceWorker|registerSW` 也无命中。没有离线缓存层。
- 静态资源是 HTTP 缓存：`no-cache` + weak ETag，允许 304 复用；index 没有显式 cache header；manifest/图标作为非 index 静态资源同样是 `no-cache` + ETag。
- 结论：PWA manifest 只是安装元数据；**不能把「离线可用」建立在 DSH 自带 SW 上**。若需要离线/预缓存，得另写 SW，且要处理认证后的 index 与 `/api` 不可缓存。
- 前缀部署下 `start_url "./"` 会解析为 `/ui/`，`scope "./"` 为 `/ui/`；这没问题，但 manifest 必须由代理在 `/ui/manifest.webmanifest` 提供（剥前缀后是 DSH 的 `/manifest.webmanifest`）。

## 5. 插件管理 API/RPC 与权限

### 5.1 原生 Remote：`/api/pluginManager/*`

- 服务：`PluginManager extends TypertRemoteService`，`super(ctx, 'pluginManager')`（`dsh-plugin-manager/src/index.ts:323,369`）。
- 线路径：`POST /api/pluginManager/<method>`，body：

```json
{"type":"client-request","rpcId":"...","method":"pluginManager/listPlugins","payload":{"args":{}}}
```

- 实测：owner cookie + 正确 body → 200；`payload` 不是恰好一个 plain-object `args` 字段 → `gateway/internal` "Remote payload must contain exactly one plain-object args field"。
- 关键方法（`@Remote` 行号）：
  - 读：`listPlugins` `:475`、`listBundles` `:499`、`inspect` `:619`、`listVersions` `:679`、`readBundleDetail` `:415`、`registries` `:603`、`listVersionExemptions` `:451`
  - 写：`setPluginEnabled` `:928`、`setBundleEnabled` `:946`、`installBundle` `:968`、`updateBundle` `:737`、`removeBundle` `:1147`、`setVersionExemption` `:464`、`waitForInstall` `:1120`、`cancelInstall` `:1130`
- 权限：`RemoteAccessService.decide()` 对 `principal.kind === 'owner'` 直接 ALLOW（`dsh-api-remote-access/src/index.ts:199-222`）；浏览器 cookie 的 Peer 就是 owner（`dsh-client-connection/src/rpc-host.ts:94,129-137`）。没有方法级 token/角色。
- `listPlugins` 会给受保护行标 `readOnlyReason: 'management-required'`，给无法寻址的行标 `'unaddressable'`（`plugin-manager/src/index.ts:483-490`）；这是行级可管理性，不是调用者权限。

### 5.2 仓库里的 admin 插件：`/api/admin/plugins*`

源码：`plugins/dsh-plugin-admin`（`@local/dsh-plugin-admin 0.1.0`）。

| 路径 | 方法 | 额外认证 |
|---|---|---|
| `/api/admin/plugins` | GET | owner cookie **+** `X-Admin-Token` |
| `/api/admin/plugins/toggle` | POST | owner cookie **+** `X-Admin-Token` |

- 注册：`ctx.connection.fetch.register`（`plugins/dsh-plugin-admin/index.js:14-34`），因此走 exact fetch route 的 owner gate（`rpc-host.ts:219-221`）。
- token：env `DSH_PLUGIN_ADMIN_TOKEN`，trim 后长度 ≥32；缺失/过短 → 503 `admin-token-unconfigured`；不匹配 → 401 `admin-token-invalid`；比较是 SHA-256 + `timingSafeEqual`（`plugins/dsh-plugin-admin/src/admin-api.js:7-10,38-50,166-180`）。
- 审计：actor 是 token 的指纹，不是用户（`admin-api.js:294` 附近；`audit.js`）。
- 本机 desktop profile 未安装该插件：无 cookie `GET /api/admin/plugins` → 401，owner cookie → 404。

**关键绕过**：原生 `/api/pluginManager/*` 不经过 admin 插件的 `X-Admin-Token`。任何 owner cookie 都可以直接调 `setPluginEnabled` / `installBundle` / `removeBundle`，无需 admin token，也无需 admin 插件。admin 插件只是「带审计的便捷入口」，不是权限边界。

### 5.3 原生 Plugins 页面：没有 HTTP 路由

- 侧栏主面板 id：`PANEL_ID = 'plugins'`（`dsh-client-ui-plugin-manager/src/client/index.ts:83`），注册为 `{name:'main', key:PANEL_ID, ...}`（`:129-149`）。
- 设置页 section id `plugins`（`dsh-client-ui-settings-plugins/src/client/index.ts:76-84`）。
- 它是客户端面板状态，复用已认证的 index；`/plugins/` 实测 404。不要把它当可反代的独立路由。

### 5.4 「普通用户请求如何被拒」

rc.5 没有普通用户：

| 请求 | 结果 |
|---|---|
| 无 cookie | 401 `unauthorized`（`/api`）或 401 HTML 提示（`/`） |
| cookie 但 Host 不在 loopback/trusted/bind IP | 403 `forbidden`（`isTrustedApiRequest`，`api-request-trust.ts:121-150`） |
| cookie 但 `Origin` 与 Host 不同 authority | 403 |
| 非 owner Peer（只可能来自 `createPeer`/API operator） | 403；exact fetch 也 403（`rpc-host.ts:219-221`） |
| 任何有效浏览器 cookie | **owner**，不是「普通用户」 |

所以「按用户拒绝插件管理」在单 DSH 进程内没有挂点；要拒绝的是「未认证/非 owner」，而所有登录者都是 owner。

**拒绝矩阵（插件相关，可枚举）**：

| 路径 | 无 cookie | owner cookie、无 `X-Admin-Token` | owner cookie + token | 非 owner API Peer |
|---|---|---|---|---|
| `/api/pluginManager/<method>` | 401 `unauthorized` | **200**（原生 API 不认 admin token） | 200 | 403 |
| `/api/admin/plugins`（仓库插件已安装时） | 401（外层 owner gate） | 401 `admin-token-invalid`；env 未配置时 503 `admin-token-unconfigured` | 200 | 403（外层 exact fetch gate） |
| `/api/bridge/*`（file-bridge 按 spec 实现时） | 401 | 200（handler 不再 admit） | N/A | 403 |
| `/plugins/events` | **200** | 200 | 200 | 200 |

来源：admin 的 401/503 与 token 校验在 `plugins/dsh-plugin-admin/src/admin-api.js:166-180`；原生 `pluginManager` 方法在 `dsh-plugin-manager/src/index.ts:928` 等；exact fetch 的非 owner 403 在 `dsh-client-connection/src/rpc-host.ts:219-221`；`/plugins/events` 无认证在 `dsh-client-hmr/src/index.ts:158-207`。

### 5.5 接 enterprise SSO / 多用户（#33 相关）

- DSH 没有 SSO、没有用户表、没有 per-user role；浏览器登录只有 launch token → owner cookie。
- 外部 SSO 只能在代理层做，然后：
  - **方案 A（推荐）**：代理保留 Host + `--trusted-host`，让 DSH 自己发 owner cookie；SSO 通过后把用户重定向到带 `?token=` 的 DSH 登录 URL。**前提是网关在 DSH 进程启动时捕获了启动 URL/token**（stdout 或进程管理器），DSH 没有「读取当前 token」的 API；捕获不到就只能走方案 B。
  - **方案 B**：代理直接签 cookie（§2.4），但必须保护 secret，且所有 SSO 用户共享同一个 owner 身份。
- `SameSite=Strict` 对 SSO 有直接影响：从 IdP 跨站跳回 DSH 的**第一次顶层导航不会带 cookie**，DSH 会 401。代理应在应用同源响应上先种 cookie 再二次跳转，或接受一次额外跳转；不能假设 IdP 回来就直接进首页。
- 一个 DSH_HOME / 一个进程只有一个 owner；要 per-user 身份，必须 per-user DSH_HOME + 进程。
- `X-Admin-Token` 是每实例 env 的静态共享值：同一实例所有管理员共用一个 token，不能区分人，不能单独撤销，轮换要改 env 并重启；审计只能记 token 指纹。它不是 SSO，也不是 per-user 凭据。

### 5.6 插件可用的注入面（实现视角）

插件能挂的 HTTP 面只有 webServer 与 connection 两层；两者的认证责任不同：

| 接缝 | 注册 API | 路径/协议 | 谁负责认证 | 来源 |
|---|---|---|---|---|
| 命名 HTTP 路由 | `ctx.webServer.register({kind:'exact' 或 'prefix', path, handler})` | 绝对 pathname；exact 或最长 prefix（`pathname === prefix` 或 `pathname.startsWith(prefix + '/')`） | **没有内建认证**；handler 自己调 `connection.admit(req)` | `dsh-host-webserver/src/index.ts:53-59,445-452,656-665` |
| 静态/兜底 | `ctx.webServer.registerFallback(...)` | 所有未匹配请求；只有一个 owner（shipped Web 是 SPA dist） | 无；SPA 自己在 index 分支调 `authorizeIndex` | `dsh-host-webserver/src/index.ts:468-483`；`dsh-host-frontend-static/src/index.ts:133-167` |
| WebSocket 升级 | `ctx.webServer.registerUpgrade({path, handler})` | 仅 exact pathname；未匹配 socket 直接销毁 | 无；handler 自己校验 | `dsh-host-webserver/src/index.ts:78-83,454-466,585-618` |
| Exact fetch | `ctx.connection.fetch.register({path, methods, requestBody:'buffered', fetch})` | 必须 `/api/...`（R25）；浏览器按 `<base>` 相对请求 | 框架 owner gate；**handler 不再 admit** | `dsh-client-connection/src/rpc-host.ts:219-221`；spec :1590,:1641 |
| Remote 方法 | `TypertRemoteService` + `@Remote` | POST `/api/<namespace>/<method>`，JSON envelope | `RemoteAccessService`；owner 直接 ALLOW | `dsh-api-remote-access/src/index.ts:199-222`；`dsh-client-connection/src/index.ts:141-165`；`dsh-api-gateway/src/index.ts:250` |
| 客户端 UI | `ctx.clientModules` / slots | 面板与设置 section；无独立 URL | 复用已认证 index | `dsh-client-ui-plugin-manager/src/client/index.ts:83,129-149` |

由此推导出的插件安全规则：**只要拿到 owner cookie，任何插件注册的 exact fetch / Remote 方法都能被直接调用**；插件自己的 token（例如 `X-Admin-Token`）是插件内部策略，不是 DSH 认证。反过来，插件若在 `webServer` 上注册路由，必须自己做 `admit`/Host/Origin 校验，否则就是未认证面（`/plugins/events` 是现成反例）。

## 6. 文件桥与管理端文件浏览

### 6.1 file-bridge 的现状

仓库 `plugins/dsh-file-bridge` **尚不存在实现**；只有 `docs/specs/v1-intranet-server.md` 的规划：

- 只写 `<workspace>/inbox/` 与 `inbox/.pending/`，不碰 attachments / DSH_HOME（spec :109）。
- 计划路由：`/api/bridge/capabilities`、`/api/bridge/upload`、`/api/bridge/commit`、`/api/bridge/delete`、`/api/bridge/uploads`（spec :844-848）。
- v1 单 workspace；unauth `/api/*` 或 `/api/bridge/*` → 401（spec :587, :1465）。
- 只允许 exact `/api/bridge/*`，不走 raw webServer/fallback；不引入 BasicAuth/forward_auth（spec :1516, :1520）。
- 认证口径：精确 Fetch 路由只对 owner Peer 开放，handler 不再 `admit`；不要注册裸 `webServer` 路由，也不接受 `Authorization` 头 token（spec :1129, :1641）。也就是说 file-bridge 的认证完全继承 DSH 的 owner cookie，插件不应再发明一套 header token。
- R25：exact fetch route 的 path 必须含 `/api`，**mount prefix 不支持**（spec :1590）。
- 安全边界原文（spec :1130）：DSH 的 read 是宿主级、write 受 cwd 限制；文件桥只写 `inbox/`；接受 `read-any`，不做 workspace 白名单；不承诺多用户隔离。

**结论**：file-bridge 本身如果按 spec 实现，路径边界是 workspace/inbox，不暴露 DSH_HOME；但它不是「通用文件浏览器」，也不提供 per-user 隔离。当前 rc.5 desktop profile 没有这个插件，无法实测其认证；标记 **[needs-info]**：目标版本是否已实现、是否仍按上述 spec。

### 6.2 `workspaceFiles` 的真实边界

`dsh-api-workspace-files/src/index.ts`：

- 头注释：file reads follow composed filesystem read access, **including paths outside the workspace**；directory listings/search/changes 才 workspace-scoped（`:6-12`）。
- `read()` 的参数文档：`path` 可以是 absolute path 或 workspace-relative；**files outside it are allowed**（`:241`）。
- `readBytes()`、`stat()` 同样走 `locateFile`，允许绝对路径（`:262-307`）。
- `list()`/`search()`/`changes()` 走 `confine()`：`ctx.fs.resolve(path,{cwd:workspaceRoot})` + `ctx.fs.contains(root,target)`，否则 `workspace-file/outside-workspace`（`:462-468`；search cwd `:368-381`；changes 目录检查 `:71-72`）。
- 读上限：`maxBytes` 2 MiB、`maxFileBytes` 32 MiB、`maxLines` 5000、`maxEntries` 2000（`:192-204`）。

**接缝含义**：

- 如果管理端文件浏览器直接暴露 `workspaceFiles.read`，它可以读 `C:\Users\s0364\.dsh\.credentials.yaml`、session、SSH key、任意主机文件。**绝对不能原样转发**。
- 只挂 workspace 根时：`workspaceFiles.list/search` 天然限制在 workspace；但 `read/stat` 不限制，必须由调用方补 `realpath` + 根目录前缀 + 符号链接检查（`fs.contains` 的语义要自己复用，不能只做字符串 `startsWith`）。
- 不要允许把 DSH_HOME 注册为 workspace；不要允许 workspace 根是 `C:\Users\s0364`、`C:\` 或包含 DSH_HOME 的父目录。
- symlink/junction：Windows 的 junction 可以绕过朴素路径检查；必须用 realpath/canonical path，并在打开后再校验，或直接禁止跨根 symlink。

### 6.3 只挂 workspace 会不会暴露 DSH_HOME？

**默认不会。** DSH 的 sessions/storages/attachments/credentials 都在 `<DSH_HOME>`，不在 workspace；本机 `D:\dsh_dev` 下没有 DSH 的 session/attachment/todo-board 目录。

**会，如果**：

- workspace 根被设为 DSH_HOME 本身，或 DSH_HOME 的父目录（如 `C:\Users\s0364`）；
- workspace 内有指向 DSH_HOME 的 symlink/junction，而浏览器跟随；
- 管理端用了 `workspaceFiles.read` 的绝对路径能力，却没有自己的 containment；
- 插件/agent 有 shell，能直接读 DSH_HOME（这属于 owner 能力，不是文件浏览器边界）。

**建议**：管理端维护独立的 `adminRoots` allowlist（只含 workspace 根），所有 read/stat/list 都先 canonicalize，再检查 `isWithin(adminRoot, target)`；显式拒绝 DSH_HOME、`%USERPROFILE%`、盘根；禁止跨根 symlink；不要把 `workspaceFiles.read` 直接当管理端 API。

### 6.4 #31 的三个问题（交叉回答）

1. **DSH 是否把会话导出到工作区？** 没有。只有浏览器下载 ZIP/Markdown（`/api/session.export`、`/api/session.markdown`），`/export` 命令不接受路径；不写 workspace。
2. **DSH 是否在 workspace 里放内部目录？** 没有。sessions/storages/attachments/todo-board/profiles/credentials 都在 DSH_HOME；workspace 只有项目文件（以及用户自己创建的东西）。计划中的 file-bridge 只写 `<workspace>/inbox/`。
3. **管理端只挂 workspace 根，能否满足？** 能覆盖项目文件；不能覆盖 DSH 的会话/缓存/凭据——这正好是安全边界。若产品需要看会话，应该单独做受控导出，而不是把 DSH_HOME 挂进来。

## 7. 升级时哪些接缝易碎

按「碎了会怎样」排序：

1. **cookie 格式 / credential record key**：`v1`、cookie 名 `dsh-auth-<hash>`、record `client-connection/browser-session`、authority 规则、`expiresAt-issuedAt` 上限。任一处改，网关代签 cookie 全部失效，表现为 401（且没有明确错误）。
2. **`/api/pluginManager/*` 的 Remote 方法名与 envelope**：`pluginManager` namespace、`{type:'client-request',rpcId,method,payload:{args}}`、方法名/参数。升级后可能 404/400/`gateway/internal`；admin 插件直接依赖这些方法。
3. **exact fetch route 的约束**：必须 `/api` 前缀、owner-only、path 精确匹配、mount prefix 不支持（spec R25）。插件升级/重写时最容易在这里 404/403。
4. **静态 fallback / `<base href>` / 资源路径**：`join(distRoot, rawPathname)`、index 注入 base、assets 相对路径。反代前缀、CSP、缓存策略一变就 404/白屏。
5. **`/api/remote.mux` 与 upgrade 注册**：路径、exact 匹配、cookie 校验、代理是否转发 Upgrade。升级后可能页面能开但 RPC/流全断。
6. **`/plugins/events` 未认证 SSE**：可能被移除、改名、加认证，或 graph 结构变化；依赖它做插件发现会碎。
7. **session 持久化格式**：当前 `session.v4.jsonl.zstd`；导出/备份脚本若按 v4 解析，升级可能不兼容。
8. **workspace domain version**：当前 domain `workspace` version 2；`workspace.json` 结构变化会让直接读文件的脚本失效。
9. **`--public-url` / `--trusted-host` 语义**：public-url 只公告、不路由；trusted-host 只放宽 fence、不给身份。升级若改 fence 规则，反代 403。
10. **TLS 终止点**：cookie 的 authority 与 `Secure` 只看 DSH listener；把 TLS 从代理挪到 DSH（或反向）会改变 cookie 名/属性，旧登录态全掉。
11. **源码行号与构建号**：安装包是 minified `lib/*.js`；`src/*.ts` 只用于阅读，不能直接 patch `lib`。本机 build `3f85d88` 与公开 tag `9c2670d3` 已不一致，升级必须重新核对行号。

**升级回归清单**（建议每次 DSH 升级后跑）：无 cookie `/` 401；root token 登录 303 + Set-Cookie；`/connect` token 302；cookie 重放 `/` 200；`/api/pluginManager/listPlugins` 200；`/api/plugin-manager/detail-file` 401/404 语义；`/api/remote.mux` 101；静态 `assets` 200；`/plugins/events` 200（若仍存在）；前缀代理 `GET /ui/` 200；WS `/ui/api/remote.mux` 101；session 列表/恢复；workspace registry 可读。

## 8. needs-info

1. **目标反代与公开 URL**：Caddy 还是 nginx？是否保留 Host？TLS 在哪终止？公开路径是否确定为 `/ui/`？这决定走「DSH 自己签 cookie」还是「网关代签」。
2. **部署模型**：每用户一个 DSH_HOME + 进程，还是单实例多人？若单实例，必须接受「所有登录者都是 owner」，不能承诺 per-user 权限。
3. **OS 隔离**：每用户独立 Windows 账号/容器，还是共用一个账号？共用账号时 DSH_HOME 与 workspace 的文件隔离不成立。
4. **管理端文件浏览范围**：只允许 workspace 根，还是需要 DSH_HOME 的某些内容（会话、日志、凭据）？后者需要单独设计，不能直接挂 DSH_HOME。
5. **file-bridge 实现状态**：目标版本是否已实现？是否仍按 `docs/specs/v1-intranet-server.md` 的「只写 inbox、接受 read-any、不承诺多用户隔离」？需要安全签字。
6. **admin token 的运维要求**：`X-Admin-Token` 是否可接受为全实例共享静态值？是否需要 per-user 审计/轮换？若是，admin 插件需要改，不能靠原生 RPC。
7. **PWA 离线要求**：rc.5 没有 SW；若要求离线打开，需另做 SW，且要解决认证后的 index/API 缓存。
8. **构建来源**：目标部署用 desktop app.asar、npm 包还是 Docker 镜像？profile 里是否安装 `dsh-plugin-admin`/`dsh-file-bridge`？本机 desktop profile 两者都没有。

## 9. 复现命令

> 以下命令在 `D:\dsh_dev` 下、本机 PowerShell 执行；`curl.exe` 是 Windows 自带 curl，不是 PowerShell alias。涉及 cookie 的脚本会读 `.credentials.yaml`，但不会打印 secret。

### 9.1 未认证面

```powershell
curl.exe -i http://127.0.0.1:50767/
curl.exe -s -o NUL -w "%{http_code} %{content_type}`n" http://127.0.0.1:50767/manifest.webmanifest
curl.exe -s -o NUL -w "%{http_code} %{content_type}`n" http://127.0.0.1:50767/assets/index-Ciz7DZxv.js
curl.exe -s --max-time 2 -o NUL -w "%{http_code} %{content_type}`n" http://127.0.0.1:50767/plugins/events
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:50767/plugins/
```

### 9.2 伪造 owner cookie + RPC

```powershell
$node = 'C:\Users\s0364\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
& $node .cache\probe-cookie.mjs
```

脚本做的事：读 `.credentials.yaml` 的 `client-connection/browser-session` secret → 按 §2.4 签 `127.0.0.1:50767` 的 cookie → 请求 `/`、`/api/pluginManager/listPlugins`、`/api/pluginManager/listBundles`、`/api/remote.mux`。

### 9.3 前缀反代

```powershell
$node = 'C:\Users\s0364\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
& $node .cache\proxy-test.mjs
```

脚本在 `127.0.0.1:50999` 起代理，剥 `/ui`，注入 upstream cookie，测 `GET /ui/`、静态 asset、RPC（改写/保留 Origin）、WS upgrade。

### 9.4 版本/源码核对

```powershell
$node = 'C:\Users\s0364\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
& $node -e "const p=require('./.cache/app-asar-rc5b/dsh/package.json'); console.log(p.name,p.version)"
& $node .cache\src-read.mjs "D:/dsh_dev/.cache/app-asar-rc5b/dsh/node_modules/@deepseek-ai/dsh-client-connection/src/browser-auth.ts" 110 45
```

## 10. 证据表

| 结论 | 证据 |
|---|---|
| launch token 每进程随机、不可配置 | `dsh-client-connection/src/browser-auth.ts:24,63-69,215` |
| secret 持久化在 DSH_HOME 凭据文件 | `browser-auth.ts:182-199`；`dsh-credentials-local/src/index.ts:61,88-94,127-146` |
| cookie 编码/属性/authority/TTL | `browser-auth.ts:78-88,116-118,131-140,146-149,371-382` |
| token 只在 `GET /` 换 cookie | `browser-auth.ts:263-305` |
| `/connect` 发 v2 cookie | `browser-auth.ts:330-348` |
| `/api` prefix 先 admit | `dsh-client-connection/src/index.ts:141-165` |
| 浏览器 cookie = owner Peer | `dsh-client-connection/src/rpc-host.ts:94,129-137` |
| owner 无条件 ALLOW | `dsh-api-remote-access/src/index.ts:199-222` |
| exact fetch 只 owner | `dsh-client-connection/src/rpc-host.ts:219-221` |
| RPC envelope/路径 | 实测 §5.1；`dsh-api-gateway/src/index.ts`；`dsh-client-connection/src/client/rpc.ts:48-56` |
| pluginManager 方法与行号 | `dsh-plugin-manager/src/index.ts:415,451,464,475,499,603,619,679,737,928,946,968,1120,1130,1147` |
| admin 插件路由/token/审计 | `plugins/dsh-plugin-admin/src/admin-api.js:7-10,38-50,166-180,294`；`index.js:14-34` |
| 原生 Plugins 页面无 HTTP 路由 | `dsh-client-ui-plugin-manager/src/client/index.ts:83,129-149`；实测 `/plugins/` 404 |
| DSH_HOME 优先级 | `dsh-home-paths/src/index.ts:12,18,124-137` |
| session 目录/文件 | `dsh-session-persistence-jsonl/src/format.ts:254-269,298-305` |
| workspace registry | `dsh-workspace/src/spec.ts:24-30,57-65,76-84`；`dsh-base/cordis.patch.yml:182-185` |
| 静态 fallback 拼原始 path | `dsh-host-frontend-static/src/index.ts:93-126`，关键 `:98` |
| `<base href="./">` | `dsh-host-frontend-static/src/index.ts:163-164` |
| WS mux 路径 | `dsh-api-gateway/src/stream-protocol.ts:7`；`index.ts:274,309` |
| `/plugins/events` 无认证 | `dsh-client-hmr/src/index.ts:158-207`；实测 §9.1 |
| Host/Origin fence | `dsh-client-connection/src/api-request-trust.ts:121-150,160-176` |
| `workspaceFiles.read` 允许绝对路径 | `dsh-api-workspace-files/src/index.ts:6-12,241,462-466` |
| file-bridge 规划边界 | `docs/specs/v1-intranet-server.md:109,587,844-848,1130,1465,1516,1520,1590` |
| 会话导出只有浏览器下载 | `dsh-session-log-export/src/routes.ts:8,14`；`index.ts:80-114`；`client/controller.ts:40-48` |
