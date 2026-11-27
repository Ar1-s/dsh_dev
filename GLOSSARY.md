# DSH 内网服务器与手机客户端

本仓规划「在 x86_64 Linux 内网主机上用 Docker 运行 DSH Web，并给手机端一个 DSH 客户端」的 v1 规格。文中 Host / Client 指 DSH 的宿主进程与浏览器端，不是 Docker 的「主机」，也不是独立客户端 App。

## Language

**宿主半 (host half)**:
插件在 DSH 宿主进程（Node）里的那部分代码，经包主入口 `exports["."]` 与 `cordis.patch.yml` 的一行装配；能写文件、注册工具与路由，但没有界面。
_Avoid_: 服务端, host 服务, 后端

**浏览器半 (client half)**:
插件在 DSH Web 页面里的那部分代码，由 `dsh.client.platform: "web"` 声明、`exports["./client"]` 提供；页面把它当 classic script 加载并注册成 Cordis 插件，只能渲染槽位 UI 与调用宿主提供的同源路由。
_Avoid_: 前端, 客户端（单独使用时）

**双端插件 (dual-half plugin)**:
同一个包名、同一个版本里同时提供宿主半与浏览器半的插件；「一个包」只是打包/发布单位，两侧不共享内存，只经同源 HTTPS 通信。
_Avoid_: 全栈插件, 前后端服务

**插件行 (plugin row)**:
profile patch 层里的一行可启停配置，其 `id` 即 patchId；DSH loader 载入后为它分配 entryId（形如 `include:<patchId>`）。管理接口以 entryId 为键，写回 profile 时用 patchId。
_Avoid_: 插件条目, 开关项

**只读原因 (readOnlyReason)**:
插件行不可被管理接口启停的原因：`null` 表示可管理，`management-required` 表示受保护的核心行，`unaddressable` 表示找不到唯一对应的 profile 行。
_Avoid_: 错误码, 权限

**管理 token (admin token)**:
管理员 HTTP API 的独立凭据，从 `DSH_PLUGIN_ADMIN_TOKEN` 读取，至少 32 字符；与 DSH owner 会话叠加校验，缺失时接口返回 503，不影响 DSH 启动。
_Avoid_: API key, 密码

**审计记录 (audit record)**:
管理接口每接受一次启停就向 JSONL 文件追加的一行 JSON：时间、事件、路由、entryId、from/to、changed、application、restartReason 与 result；其中 actor 是管理 token 的 SHA-256 前 16 位，原始 token 绝不落盘。被拒绝的请求不记。
_Avoid_: 日志行, 操作历史
