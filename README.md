# 多用户网关原型（#30）

验证 A 方案的 authority 变体：**每用户端口**。

```
browser ──► platform gateway :38090   (login, platform session, redirect)
   │
   ├──► Caddy :38091 ──► alice DSH :3080   (separate DSH_HOME / container)
   └──► Caddy :38092 ──► bob   DSH :3080   (separate DSH_HOME / container)
```

- 浏览器只拿到平台会话 cookie（`proto_sid`），以及该用户端口下 DSH 自己签发的 `dsh-auth-*` cookie。
- 网关不读取、不注入、也不保存 DSH 的 cookie 或签名密钥；它只把启动 token 放进一次 302。
- Caddy 只做每用户端口到该用户 DSH 的转发，并额外提供 PWA manifest / icons。
- DSH 看到的 Host 是 `127.0.0.1:38091` / `127.0.0.1:38092`，所以每个用户的 cookie authority 不同。

## 运行

需要 Docker Desktop（Linux 容器）和 Node 24。Node 不在 PATH 时：

```powershell
$env:DSH_NODE = "C:\Users\<you>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
./start.ps1
node test.mjs
```

打开 <http://127.0.0.1:38090/>，用 `alice / alice-password` 或 `bob / bob-password` 登录。

停止并清理：

```powershell
./stop.ps1
```

## 测试断言

`test.mjs` 覆盖：

1. alice / bob 平台登录；
2. `/launch` 分别跳到 38091 / 38092；
3. token 换取 `dsh-auth-*`，DSH 根路径 200；
4. alice cookie 在 bob 端口 401，反之亦然；
5. WebSocket `/api/remote.mux` 升级 101；
6. manifest 200 且 `application/manifest+json`；
7. 记录启动 token 是否可重复使用（影响生产登录交接设计）。

## 原型边界

- 用户、密码、平台会话都在内存里；不是 Postgres，不是生产认证。
- HTTP + loopback；没有 TLS。真实部署的 `Secure` / `__Host-` cookie 需要 HTTPS。
- 每用户端口是 authority 的等价物；100+ 用户时端口分配、Caddy 配置和健康检查需要控制面生成，不能手写。
- 启动 token 从容器日志读取并写到 `runtime/tokens/`，文件敏感，已被 `.gitignore` 忽略。
- 这不是“共享一个 DSH 进程内的多租户”；隔离单位仍是每用户 DSH 运行时。原型的目的是验证网关/authority/cookie 这一层。
