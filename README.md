# 每用户运行时原型（#36）

一次性原型（throwaway），回答 #36 的五个风险项：**脚本化开通/销毁、失败重建、凭据与 cookie 生命周期、边缘路由一致性、10 并发资源曲线**。
分支 `prototype/per-user-runtime`，基于 #30 的每用户端口 authority 变体，但**删掉了启动 token 链**：网关不再从 docker logs 抓 token，URL 里永远没有 token。

```
browser ──► gateway :38090 ──► provisioner :38099（唯一持有 secret 的控制面）
                │                    │  docker CLI + Caddy admin API（docker exec 进 edge）
                │                    ▼
                │              dsh-life-<user> 容器（DSH :3080，不发布任何端口）
                └──302+Set-Cookie──► edge Caddy :38101–38199 ──► 对应用户容器
```

## 核心机制

- **凭据预写**：开通时先往用户卷写 `.credentials.yaml`（0600，uid 1000），DSH 首启**复用**该 secret，而不是自己生成。provisioner 是唯一持有 secret 的进程；网关零 secret。
- **一次性 ticket → exchange**：网关 /launch 向 provisioner 要 ticket，exchange 换 `Set-Cookie: dsh-auth-<sha256(authority)>`（HMAC，authority=127.0.0.1:<用户端口>），302 的 Location **不带任何 query**。ticket 二次兑换 409；每次 exchange 记一行 ledger（不含 secret/cookie 值）。
- **终身保号**：端口分配器扫描含 destroyed 的全部记录；destroy 保留端口/secret/卷，rebuild 回到**同一 authority**，旧 cookie 继续有效。
- **单一 deny 模板**：所有用户（含管理员 alice）的边缘 server 用同一个模板，插件管理路径一律 403（含裸路径与 /* 子路径），无豁免、无分叉。
- **全量配置同步**：任何变更都从 state 渲染完整 Caddy JSON 并 POST /load；edge 重启后动态路由丢失，`replay` 从 state 恢复（断言 H）。
- **隔离边界是挂载拓扑，不是 uid**：镜像里所有 DSH 都跑 uid 1000。误配探针证明：若把两个用户卷挂进同一容器，uid 1000 能读对方的 0600 凭据。生产 CI 必须断言每用户只挂自己的卷（#27 可考虑 uid 多样化）。

## 运行

前置：Docker Desktop 引擎正常（本机修复过程见 #36 评论与《DSH沙箱手动启动流程》）、镜像 `dsh-sandbox:0.2.2-rc.5`、Node 22+。

```powershell
$env:DSH_NODE = "C:\Users\<you>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1   # edge + provisioner + alice/bob + gateway
powershell -NoProfile -ExecutionPolicy Bypass -File .\stop.ps1    # 只动 dsh-life-*；-Purge 才删卷
```

打开 <http://127.0.0.1:38090/>，`alice / alice-password`（管理员）或 `bob / bob-password`（普通用户）。

```powershell
node verify.mjs                       # A–J 断言套件 → runtime/verify-report.md
node measure.mjs --count 10 --idle 60 # 并发资源曲线 → runtime/measurements/
node lifecycle.mjs list|consistency|replay|create|start|stop|destroy|rebuild|kill|purge ...
```

## 本地结果（2026-12-07，Windows 宿主 + Docker Desktop WSL2）

- **verify.mjs：20/20 PASS**（A 凭据预写/复用、B ticket/ledger/无泄漏、C 跨用户 cookie 401、D deny 一致性+WS 101、E 端口不发布、F 挂载审计、G 终身保号+同端口重建、H edge 重启+replay、I 停启保留数据与登录、J kill 后重建）。
- **measure 冒烟（3 并发，1g/1cpu）**：ramp 32.1s，boot 平均 25.1s，idle 平均 326 MiB/实例，峰值合计 992 MiB。
- **10 并发曲线未在本地跑**：宿主 15.8 GiB 内存当时仅剩 ~1.2 GiB 可用，10×1g 不安全。按维护者决定，权威曲线在 10.10.4.71 隔离环境复测（step 2）。

## 与生产的差异（原型边界）

| 原型 | 生产 |
|---|---|
| runtime/state.json | Postgres instances 表 |
| 内存 ticket Map | 持久化一次性凭证 |
| purge 立即删卷放端口 | #27 的 30 天 tombstone 流程 |
| docker exec curl 全量 /load（Windows 命令行 ~32KB 上限，~12 用户内够用） | 正式 admin 通道或增量 API |
| 单 edge、HTTP、无 TLS | 高可用边缘 + TLS |
| 每用户 1g/1cpu 固定 | 按套餐配额 |

## 文件

- `provisioner.mjs` — 控制面 HTTP API（127.0.0.1:38099，X-Provisioner-Token）
- `gateway/server.mjs` — 登录 + /launch（零 secret、零 URL token）
- `lib/docker.mjs` `lib/store.mjs` `lib/creds.mjs` `lib/caddy.mjs` — CLI 包装 / state / 凭据与 cookie / 边缘模板与同步
- `compose.edge.yml` `caddy/Caddyfile` — 仅 edge；Caddyfile 只设 admin 监听，路由全部来自 state
- `verify.mjs` `measure.mjs` `lifecycle.mjs` — 断言 / 测量 / 运维 CLI
- `deploy/sandbox/` — 沿用 #30 的镜像与 entrypoint（未改）
