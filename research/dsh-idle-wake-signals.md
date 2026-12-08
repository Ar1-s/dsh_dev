# DSH 空闲睡眠与按需唤醒：外部忙碌信号 与 stop/start 无感恢复（事实调查）

- 日期：2026-12-08　调查人：wake-signals（research 子代理）
- 关联：Ar1-s/dsh_dev 票 #61「动态活跃：空闲睡眠与按需唤醒」（grilling）；多用户拓扑 A（每用户一个独立容器，外部 provisioner 持 Docker 控制面 + 该用户 DSH 的 owner cookie）。
- 范围：**只查事实，不做产品决策**。两个问题：
  1. 外部 provisioner 经 HTTP 能否拿到「该用户此刻是否有正在跑的 agent 轮次 / 活跃会话」的确定信号？
  2. 容器 docker stop→start 后，旧浏览器标签页能否无感恢复（自动重连 + 免重新登录）？并 reconcile 验收文档「重启后 owner session 失效」的反向说法。
- 约束遵守：全程只读源码/文档/既有笔记；未触碰任何运行中容器，未做 docker stop/start 实测。

## TL;DR（两问各一句话）

1. **外部忙碌信号可得，且是确定信号**：持 owner cookie `POST /api/session/list` 即返回每个会话的 `running` / `agentAvailable` 布尔；单会话可用 `/api/session/state`、长轮询 `/api/session/wait`、mux 流 `session/observeState`。`running=true` 覆盖整轮驱动期（**包括等 LLM API 返回**），因此不需要 CPU 近似；docker stats CPU% 阈值只能做兜底，会漏判「等 LLM 的低 CPU 忙碌」，还会把启动突发误判为忙。
2. **stop/start（保卷）后旧标签页无感恢复，无需重新登录**：v1 浏览器 cookie 是无状态 HMAC、签名密钥持久化在数据卷里；客户端无限自动重连（cap 500ms→10s、实际延迟为 cap 的 50–100%），owner Peer 每进程自动重建，UI 经 connection/reset + control baseline 自动重同步。验收文档 :82 的「owner session 失效」只对 **down -v/换卷（换密钥）**、**旧登录 URL（token 每进程必换）**、**v2 API 凭据（内存态、socket 关闭即撤销）** 成立，对纯 stop/start/restart 不成立。

## 来源基线

- **SRC** = `D:\dsh_dev\.cache\app-asar-rc5b\dsh\node_modules\@deepseek-ai\`：本机安装包 0.2.2-rc.5（build commit 3f85d88）抽取出的带源码 npm 包（337 包）。下文 SRC 相对路径均指此处；行号以本机安装包为准。公开 tag `dsh-v0.2.2-rc.5`（9c2670d3）内容一致但行号可能有偏移。
- 包名↔monorepo 映射（已核实部分）：dsh-client-connection=packages/client/connection、dsh-api-gateway=packages/api/gateway、dsh-api-remote-access=packages/api/remote-access（见 .research-worktrees/dsh-rc5-seams/research/dsh-rc5-seams.md:23-40）。
- **REPO** = `D:\dsh_dev`（main @ bed33c4）。deploy/、docs/ 路径相对 REPO。
- 既有笔记（复用，避免重复劳动）：
  - .research-worktrees/intranet-https-auth/research/intranet-https-auth.md（cookie/密钥/撤销/e2e）
  - .research-worktrees/dsh-rc5-seams/research/dsh-rc5-seams.md（路由表/envelope/owner principal）
  - .research-worktrees/multi-user-isolation/research/multi-user-isolation.md（idle CPU/内存实测）
  - .research-worktrees/agents-anywhere/research/agents-anywhere.md、.research-worktrees/mobile-dsh-client/research/mobile-dsh-client.md（ctx-only API）
- 读法备注：抽取源码在本机被透明加密，普通文件读取拿到密文；本次用宿主 ripgrep（受信任进程）按行读取明文，所有行号均经实际读取核对。

---

## Q1 外部可见的「忙碌/活跃任务」信号

### 1.1 传输面：哪些是外部 HTTP 可达，哪些是宿主插件 ctx API

**外部 HTTP 可达（owner cookie 即可）**：
- 一元 RPC：`POST /api/<namespace>/<method>`，JSON envelope `{type:'client-request', rpcId, method, payload}`（SRC/dsh-client-connection/src/client/rpc.ts:40-57；schema 见 SRC/dsh-client-connection/src/rpc-schema.ts:35-40；服务端仅接受 POST+application/json 并校验 envelope：SRC/dsh-client-connection/src/rpc-host.ts:304-349，:328 safeParse、:342 分发 payload）。
- `/api` 前缀路由先过 admit（SRC/dsh-client-connection/src/rpc-host.ts:253-277）；admit 对有效 v1 浏览器 cookie 直接返回进程级 owner Peer（:129-137，尤其 :133）。
- Gateway 把 endpoint 解析成 @Remote 方法并校验参数（SRC/dsh-api-gateway/src/index.ts:249 intercept('/api')；invokeRpc:771-790；prepareInvocation:793-825，:800 assertExactArguments、:801 validateArguments；**owner principal 跳过资源级访问决策** :804）。payload 形如 `{args:{...}}`（按参数名键控；与 dsh-rc5-seams.md:217-224 的实测 envelope 一致）。
- owner 无条件放行：SRC/dsh-api-remote-access/src/index.ts:199-222，:202 `if (principal.kind === 'owner' || action === FOLLOW_ACTION) return ALLOW`。
- 事件/流：mux WebSocket `/api/remote.mux`（exact upgrade 路由：SRC/dsh-api-gateway/src/index.ts:274-276）。**v1 浏览器 cookie 也能开 mux**：admitConnection 复用 admit（SRC/dsh-client-connection/src/rpc-host.ts:145-162），browserPeer 不在 peers Map 里→:148-149 走 no-op release 路径（无 409 占用、无关闭撤销）；与 dsh-rc5-seams.md:11 实测「WS /api/remote.mux 101」一致。@Remote({mode:'stream'}) 方法经此 WS 多路复用（SRC/dsh-api-gateway/src/client/stream-client.ts:113-159）。

**仅宿主插件进程内可用（外部 HTTP 不可达）**：
- `ctx.sessions` / `ctx.sessionQuery` / `ctx.agents`：dsh-session-query 包**没有任何 @Remote 装饰器**（对 SRC 全部 337 包 grep `@Remote(` 共 204 命中，session-query 为 0）；sessionQuery.listSessions() 是进程内 ctx API（.research-worktrees/agents-anywhere/research/agents-anywhere.md:42-43）。
- `ctx.agents.get(sessionId)`→`agent.inject/followup`、`agents.get` 返回 undefined=没有活 Agent：宿主插件 API（.research-worktrees/mobile-dsh-client/research/mobile-dsh-client.md:132-137）。
- 外部等价物不是这些 ctx API，而是下面 1.2 的 session namespace HTTP 端点（它们内部正是读 ctx.agents）。

### 1.2 确定信号：session namespace 的 HTTP 端点（rc.5）

SessionController 注册 namespace `'session'`（SRC/dsh-api-session-controller/src/index.ts:179）。相关 @Remote：

| 端点（POST /api/session/…） | 装饰器行 | 返回 | 用途 |
|---|---|---|---|
| list | index.ts:281-285 | SessionListValue{items:SessionSummary[]} | 一次拿全部会话的 running/agentAvailable |
| state | index.ts:575-578 | SessionState | 单会话被动状态快照 |
| wait | index.ts:597-600 | SessionWaitValue | 长轮询到 idle/input-required/timeout（缺省 30s） |
| observeState（stream） | index.ts:586-589 | SessionState 全量替换流 | mux 上订阅单会话状态变化 |
| control（stream） | index.ts:630-648 | 宿主-wide baseline+projection 帧 | 客户端 UI 用的全量控制流（按 allows 过滤） |
| observeEvent / observeProjections / follow / events / page | index.ts:553 / :564 / :609 / :542 / :531(deprecated) | 事件/投影/历史 | 辅助 |
| cancel / prompt / create / search | index.ts:519 / :467 / :306 / :295 | — | 写操作（非信号） |

（以上行号均指 SRC/dsh-api-session-controller/src/index.ts。）

**关键字段（SRC/dsh-api-session-controller/src/types.ts）**：
- `SessionSummary`:154-167，含 **`agentAvailable`:156**（注释原文 "Whether this Session currently owns a live Agent"）、**`running`:161**、`updatedAt`:160、`blank`:162、`origin?:'subagent'`:164、`cwd`:165。
- `SessionListRequest`:247-249 仅 `{cursor?}`；`SessionListValue`:252-254。
- **`SessionState`:611-621 = {cursor, active:boolean, running:boolean, queue:SessionQueuedItem[]|null, pendingInput:('approval'|'question'|'other')[]}**；请求 `SessionStateRequest`:624-626 = {sessionId}。
- `SessionWaitRequest`:629-635（timeoutMs 缺省 30s、afterSeq、maxMessages）；`SessionWaitValue`:645-649 = {reason:'idle'|'input-required'|'timeout', state, output}。
- 事件 `api-session/status(sessionId, running)`:698、`api-session/activity(sessionId, updatedAt)`:705——mux 上可推 running 变化。

**running 的来源（不是猜测，是直读 live agent）**：
- list：SRC/dsh-api-session-controller/src/list.ts:131 `agentAvailable = ctx.agents.get(session.id)?.session === session`；:133 `running = ctx.agents.get(session.id)?.status === 'running'`；无 live agent 的冷行 :186-188 两者皆 false。list 结果按 ctx.remoteAccess.allows 过滤（index.ts:281-285），owner 全量可见（1.1 的 ALLOW）。
- state：SRC/dsh-api-session-controller/src/state/controller.ts readState:134-162——有活 agent→`{active:true, running: agent.status==='running' (:142), queue, pendingInput}`；无活 agent→冷读 `{active:false, running:false, queue:null}`:152-158。pendingInput 采样自 typertGateway.getPendingRemoteEvents():166。
- wait：state/controller.ts:56-122，**不取消执行**；computeWaitAction:192-197：pendingInput>0→input-required；running→continue；!active→idle；active&&!running→check-idle（与 agent.whenIdle() 竞速）。DEFAULT_WAIT_TIMEOUT_MS=30_000:18。

### 1.3 running 的语义边界：覆盖等 LLM API 的时间

- `AgentStatus = 'idle' | 'running'`（SRC/dsh-agent/src/runtime-types.ts:129-136），doc 原文："running begins when waking input starts cancellable pre-step processing and lasts while the driver drains, closes, or checkpoints turns"。status 属性:201、whenIdle():221、'agent/status' 事件:310。
- 实现：SRC/dsh-agent-loop/src/agent.ts Phase:53-61 = idle|maintenance|running{abort,turn,step,wakeRequested}；**get status():157-159：phase 为 idle/maintenance→'idle'，否则 'running'**；wakeDriver:235-257 先 setPhase(running) 再 kick；kick:274-287 `while (await this.turn()) {}` 整个驱动循环期间 phase 保持 running，finally 才置 idle。
- **推论（事实级）**：一个 turn 内部等待 LLM API 响应时，phase 仍在 running 区间内→`running=true`。即 HTTP 信号不会漏判「低 CPU 但在跑」的窗口；这正是 CPU 阈值的盲区（1.5）。
- **已知盲区（维护任务）**：runMaintenance 期间公开 status 保持 'idle'（SRC/dsh-agent/src/runtime-types.ts:223-232；agent.ts:157-159 把 maintenance 映射为 'idle'）。压缩/维护等后台工作不算 running——若睡眠策略要保护维护窗口，running 信号看不到它（未核实维护期间是否有其它外部可见标志）。
- **等待用户输入**：active=true 但 running=false，pendingInput 非空（types.ts:608,620）；wait 返回 reason='input-required'。这类会话「活跃但不在跑」，睡眠策略需自行区分（产品决策，不在本笔记范围）。

### 1.4 辅助信号（非轮次级）

- goal：`POST /api/goal/get`（SRC/dsh-goal/src/index.ts:278；另有 edit:330/pause:353/resume:365/complete:392/clear:434/create:645）——长期目标 phase 可作「该用户有长任务」的粗信号。
- 后台 job：namespace 'job'（SRC/dsh-api-job-controller/src/index.ts:59），stream roster:75,:90、kill:109——mux 上可看每会话后台 job 名册。
- 定时任务：SRC/dsh-schedule/src/index.ts list:427/catalog:440/view:450/history:477/run:494 等。
- 子代理：SRC/dsh-subagent/src/index.ts prompt:450/interruptByUser:503；SessionSummary.origin='subagent'（types.ts:164）可辨子代理会话。
- 这些是补充维度；**轮次级确定信号以 1.2 的 running/active 为准**。

### 1.5 docker stats CPU% 近似：可行性与盲区（仅当不用 HTTP 信号时）

- idle 基线（既有实测，.research-worktrees/multi-user-isolation/research/multi-user-isolation.md:151-160）：idle CPU 0.2–1.9%（稳定态 0.22–0.29%）、idle 内存 425–435MiB、PIDs 12；live 样本（2 会话+插件）1.937GiB / CPU 1.02%；**启动 CPU 突发 130–280%**；首启 18–27s、热启 7–8s（同笔记:13）。agent 跑构建/测试也会突发（同笔记:200）。
- 盲区一（任务点名重点）：**agent 等 LLM API 返回时 CPU 很低但任务仍在跑**——源码证实此时 running=true（1.3），CPU 阈值会漏判为空闲→误睡正在跑任务的用户。
- 盲区二：maintenance 阶段 status='idle' 但有实际 CPU 工作（1.3）；反向地，低 CPU 阈值也可能睡掉正在维护的容器。
- 盲区三：stop→start 后启动突发 130–280% 会被 CPU 阈值误判为「忙」（唤醒风暴自我强化）。
- 结论（事实级）：CPU% 只能做粗兜底；**rc.5 已提供确定的 HTTP running 信号，无需近似**。

### 1.6 provisioner 最小调用示例（事实演示，非产品建议）

```http
POST /api/session/list HTTP/1.1
Host: <用户容器 authority>
Cookie: dsh-auth-<sha256(authority)前缀>=v1.<b64url payload>.<b64url HMAC>
Content-Type: application/json

{"type":"client-request","rpcId":1,"method":"session/list","payload":{"args":{}}}
```

响应 envelope `{type:'server-response',rpcId,result:{ok:true,value:{items:[{…,running:true,agentAvailable:true,…}]}}}`（rpc-schema.ts:43-47；SessionSummary 字段见 1.2）。单会话：method='session/state'，payload={"args":{"sessionId":"…"}}；长轮询：method='session/wait'，args 加 timeoutMs。envelope/路由实测先例：dsh-rc5-seams.md:11,:207,:217-224。
注意：cookie 的 authority 绑定 host+port（intranet-https-auth.md:38），provisioner 必须按浏览器看到的 authority 携带 Host（同笔记:45）。

---

## Q2 stop/start 后客户端能否无感恢复

### 2.1 客户端自动重连：退避区间（一手源码）

- 默认参数：SRC/dsh-client-connection/src/recovery-config.ts:26-28 `backoffBaseMs=500, backoffFactor=2, backoffMaxMs=10_000`；:6 注释 "actual delay is 50–100% of the cap"；:10 "retries continue at this cap"（**无限重试**）；generationReadyWarnMs=3000:29、generationReadyTimeoutMs=15000:30（单次握手超时取消该 generation，继续重试）。
- 算法：SRC/dsh-client-connection/src/client/connection.ts backoffCap:139-142 = min(max, base·factor^(attempt-1))；backoffDelay:144-147 = cap/2 + random()·(cap/2)；重连主循环 loop:164-268 while(running) 无限重连，成功后 attempt=0:253；断线日志 console.warn('[connection] connection lost, retry #N'):196。
- **cap 序列：500, 1000, 2000, 4000, 8000, 10000, 10000, … ms；实际延迟为 cap 的 50–100%**（首试约 250–500ms）。证实 intranet-https-auth.md:90 的「500ms→10s 退避」转述。
- 离线暂停：setNetworkAvailable:127-137 + loop:167-176（浏览器 offline 时暂停，online 重置 attempt 立即重试）；手动 reconnect():113-121 重置 attempt。
- mux 层：SRC/dsh-api-gateway/src/client/stream-client.ts:69 默认 openSocket=()=>new WebSocket(remoteStreamUrl())；remoteStreamUrl:502-510 把 '/api/remote.mux' 相对 document.baseURI 解析成 ws/wss（**同源 WS 握手自动带 cookie**）；reconnect():84-99 close(4000) 后立即新尝试；lost():346-359 failAll 逻辑流，waitForReconnect=true（interactions='answer'，即正常浏览器 UI）时等待 Connection 换新 socket；open():113-159 一条物理 WS 多路复用逻辑流。接线：SRC/dsh-api-gateway/src/client/index.ts:159-162。
- **每次重连成功发 `connection/reset`**：SRC/dsh-api-gateway/src/client/index.ts:178-183（onConnected:179 emit、onReconnectRequested:180-182 streams.reconnect()）。全仓 34 处监听该事件刷新 UI store（例：SRC/dsh-client-ui-settings/src/client/index.ts:44、SRC/dsh-client-ui-plugin-manager/src/client/index.ts:121、SRC/dsh-client-ui-model-selection/src/client/service.ts:50）。
- 会话 UI 自动重同步：SRC/dsh-api-session-controller/src/client/index.ts:116-126 订阅 api-session/added/removed/status(sessionId,running)/activity/error；:128-140 每个新 connection generation→sessions.handleConnected()+control.restart()+control.start() 重取 control baseline（:134 注释 "A ready control baseline may arrive before Cordis delivers connection/reset"）。**重连后无需手动刷新页面**。

### 2.2 为什么 stop/start（保卷）后无需重新登录

- **v1 浏览器 cookie 是无状态签名凭据**：payload {version:1, authority, issuedAt, expiresAt}（SRC/dsh-client-connection/src/browser-auth.ts:29-34）；格式 v1.<b64url JSON>.<b64url HMAC-SHA256(secret,body)>（encodeCookie:146-149）；校验 authenticate:371-383 只验 HMAC+authority+过期，**服务端没有会话存储**。cookie 属性 Max-Age（默认 30 天）/Path=/ HttpOnly SameSite=Strict（sessionCookie:131-140；TLS 监听器加 Secure）。
- **签名密钥持久化**：initializeSecret:182-199 已有凭据记录则复用、无则生成；记录键 credentialKey('client-connection','browser-session'):14，落盘 $DSH_HOME/.credentials.yaml（0600）（intranet-https-auth.md:37 已核实）。**只要数据卷在，重启不换密钥→旧 cookie 仍有效**。
- **owner Peer 每进程自动重建**：browserPeer=new Peer(ctx,{principal:{kind:'owner'}}) 在 RpcHost 构造器创建（SRC/dsh-client-connection/src/rpc-host.ts:94）；admit:129-137 对有效 v1 cookie 直接返回它（:133）——不存在「需要恢复的服务端 session」。
- **官方 e2e 断言**：apps/cli/tests/web-auth.e2e.ts@rc.5 明确验证「新 launch token + 旧 cookie 仍然 200」（intranet-https-auth.md:40,:51,:53 引；GitHub: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/cli/tests/web-auth.e2e.ts）。rc.5 无 logout（同笔记:52）。
- **换的只是登录 URL**：launch token=每进程 randomBytes(32)、WeakMap 不持久化（browser-auth.ts:22,:61-67）→旧 `/?token=…` URL 任何重启后必失效（验收文档:58 正确）；但**已持有 cookie 的标签页不需要 URL**。
- 容器侧配合：DSH 以 PID1 运行（deploy/sandbox/entrypoint.sh:128 注释 "Keep DSH as PID 1 so docker stop reaches it directly"、:131-134 exec setpriv）→docker stop 的 SIGTERM 直达 DSH；start 后同卷同密钥。
- 综合 2.1+2.2：**stop→start 期间旧标签页表现为「重新连接中」，start 完成后 ≤10s（cap 上限，实际 5–10s 抖动）内自动重连、owner peer 自动重建、UI 自动重同步，全程无需重新登录/重发凭据**。（未做本次实测；依据=源码+官方 e2e+既有笔记，见 2.5 限制。）

### 2.3 reconcile：验收文档 :82「重启后 owner session 失效」是否矛盾

文档原文（.research-worktrees/dsh-rc5-seams/docs/acceptance/plugin-admin-local-setup-2026-11-30.zh.md:82）：
> 容器被 up/smoke/lifecycle 重建或重启后，旧标签页的 owner session 会失效，WebSocket /api/remote.mux 可能一直重试并停在「重新连接中」。刷新标签页并用新的登录 URL 即可。

同文档 :58 登录 URL「同一容器生命周期内可复用，容器重启或重建后失效」；:195 docker restart 保留数据卷；:200 down 会删除 dsh-sandbox-dsh-home 卷。

**沙箱生命周期脚本实际做什么（一手，REPO 相对路径）**：
- deploy/sandbox/compose.yml:21-22 DSH_HOME=/data/dsh-home；:33-34 卷 dsh-home:/data/dsh-home；:93-95 命名卷 name: dsh-sandbox-dsh-home。
- deploy/sandbox/sandbox.mjs：up():221-224 = compose up -d --build --wait（**不带 -v，卷保留**）；smoke():226-230 = 同 up + build smoke + run --rm；down():232-241 = compose **down -v** --remove-orphans（:240，**-v 删卷**）；verify:357-365 = offline→down→up→smoke→collect→down→lifecycle（**流程里含两次 down -v**）；usage:323 "down: Remove containers, network, and test volume"。
- deploy/sandbox/lifecycle.mjs：phase1:264-266 = down -v + up --build（**全新卷**从 image seed 初始化）；phase2 "restart":280-300 = **docker restart CONTAINER**:292，断言 seed 指纹不变:299、cordis.patch.yml 保留:295；phase3 "upgrade":330 = compose up -d --no-build --wait --force-recreate（-upgrade tag），**卷保留**，seed refresh 只加一个 profile backup:336、卷 adopting 新指纹:352-353。
- deploy/sandbox/entrypoint.sh：只 seed profiles/——无 package.json 时初始复制:31-33；seed-id 变化→备份旧 profile+复制新 seed+保留 cordis.patch.yml:34-51；**从不触碰 $DSH_HOME/.credentials.yaml**（全文无 credentials 写入）。

**结论：不矛盾，是文档过度概括。** 分三种情况：
1. **docker stop/start、docker restart、compose up/recreate（卷保留）**：密钥不变→v1 cookie 仍有效→自动重连+owner Peer 自动重建→**无需重新登录**。lifecycle phase2 的断言（seed 指纹不变:299）与此一致。
2. **down -v / 全新卷（verify、lifecycle phase1、smoke 前置）**：initializeSecret 生成**新密钥**→旧 cookie HMAC 校验失败 401→客户端无限重试但永远 401，**正好表现为 doc:82 描述的「一直重试并停在重新连接中」**；此时必须用新登录 URL。doc:82 的观察对应这类含 down -v 的流程（或 smoke 的全新浏览器上下文），而非纯 docker restart。
3. **旧登录 URL**：launch token 每进程必换→任何重启后旧 URL 失效（doc:58 正确）；这与「cookie 是否有效」是两回事。
- 建议（事实级备注）：doc:82 宜改写为区分「restart/recreate（保卷）→cookie 仍有效、自动恢复」与「down -v/换卷→需新登录 URL」。（改文档本身不在本次只读范围。）

### 2.4 provisioner 的 v2 API 凭据：与浏览器不同，重启后必须重发

- /connect?token=…&interactions=none|answer 建 owner Peer 并发 **v2 cookie**（payload 加 id:PeerId；browser-auth.ts:36-39,:314-348）。
- v2 校验 authenticateApi:366-369 只解出 PeerId，注释明确 "without creating or reviving its operator"；admit 查**内存 Map** this.peers.get(id)（rpc-host.ts:134-136），进程重启后 Map 为空→**旧 v2 cookie 401**。
- 每个 API Peer 只允许一条 mux WS（admitConnection:145-162，重复 409:150）；**socket 关闭即撤销凭据**（release():155-160 peers.delete+peer.dispose）；未建 WS 的 peer 留到 Host 退出（intranet-https-auth.md:56-57）。
- **推论（事实级）**：provisioner 若走 /connect+v2，容器任何重启/WS 断线后都必须拿**新 launch token** 重走 /connect；若改用 v1 浏览器 cookie（/?token= 换取）做一元 HTTP 轮询甚至 mux 订阅（1.1：v1 可开 mux 且无关闭撤销），则凭据跨 stop/start 存活（同密钥）。launch token 的获取途径：沙箱流程把登录 URL 存 .cache/sandbox-login-url.txt（验收文档:58），token 本身每进程随机、只能从容器启动输出/管理流程取得（browser-auth.ts:61-67；未核实容器 stdout 是否直接打印 token——既有笔记未记录该细节）。

### 2.5 未核实项与证据限制（明说，不编造）

- **未做本次 stop/start 实测**（任务约束：不干扰环境）。2.2 的「无感恢复」结论依据=源码逻辑链（无状态 cookie+持久密钥+无限重连+peer 自动重建）+官方 e2e 断言（新 token+旧 cookie 仍 200）+lifecycle phase2 保卷断言；置信度高但非本次端到端实证。
- 既有重连实验 .cache/reconnect-test.mjs（playwright 打开登录 URL、记录 WS open/close、检查「重新连接中」、截图 .cache/reconnect-test.png）**日志 .cache/reconnect-test.log 为 0 字节**——无可复用的实证结果。
- doc:82 观察的具体触发场景（哪一次 down -v / 哪个浏览器上下文）是从脚本流程**推断**的最合理解释，未逐条复现。
- maintenance 期间是否有其它外部可见忙碌标志：未核实（1.3 只确认公开 status='idle'）。
- 容器 stdout 是否打印 launch token：未核实（2.4）。

## 附：本次新增核实的一手源码清单（SRC 相对）

- dsh-api-session-controller/src/index.ts:179,281-285,519,531,542,553,564,575-578,586-589,597-600,609,620,630-648
- dsh-api-session-controller/src/types.ts:154-167,247-254,608,611-621,624-635,645-649,698,705
- dsh-api-session-controller/src/list.ts:131,133,186-188
- dsh-api-session-controller/src/state/controller.ts:18,56-122,134-162,166,192-197
- dsh-api-session-controller/src/client/index.ts:116-140
- dsh-agent/src/runtime-types.ts:129-136,201,221,223-232,310
- dsh-agent-loop/src/agent.ts:53-61,157-159,162-169,235-257,274-287
- dsh-client-connection/src/recovery-config.ts:6,10,26-30
- dsh-client-connection/src/client/connection.ts:113-121,127-137,139-147,164-268
- dsh-client-connection/src/client/rpc.ts:40-57
- dsh-client-connection/src/rpc-schema.ts:35-47
- dsh-client-connection/src/rpc-host.ts:94,129-137,145-162,169-173,253-277,304-349
- dsh-client-connection/src/browser-auth.ts:14,22,29-39,61-67,131-140,146-149,182-199,263-305,314-348,356-358,366-369,371-383
- dsh-api-gateway/src/index.ts:249,274-276,771-825
- dsh-api-gateway/src/client/index.ts:159-162,178-183
- dsh-api-gateway/src/client/stream-client.ts:69,84-99,113-159,346-359,502-510
- dsh-api-remote-access/src/index.ts:199-222
- dsh-goal/src/index.ts:278,330,353,365,392,434,645
- dsh-api-job-controller/src/index.ts:59,75,90,109
- dsh-schedule/src/index.ts:427,440,450,477,494
- dsh-subagent/src/index.ts:450,503
- REPO：deploy/sandbox/compose.yml:21-22,33-34,93-95；deploy/sandbox/sandbox.mjs:221-241,323,357-365；deploy/sandbox/lifecycle.mjs:264-266,280-300,330,336,352-353；deploy/sandbox/entrypoint.sh:31-51,128,131-134
