# 插件集中启停管理：本机 Docker 测试环境搭建报告

- 日期：2026-11-30（Asia/Shanghai）
- 仓库：`Ar1-s/dsh_dev`，分支 `main`
- 功能基线：`b587d74`（已推送到 `origin/main`）
- 范围：本机 Docker 沙箱、Admin API、审计、客户端 HMR 验收；**不包含生产部署**
- 结论：环境已启动，smoke PASS，三个沙箱 fixture 行均为 enabled，可用于本机测试

## 1. 摘要

本机测试环境已经搭好：

- Docker Desktop 使用 Linux containers，沙箱容器 `dsh-sandbox-dsh` 处于 healthy 状态。
- 访问入口只绑定回环地址 `127.0.0.1:38080`。
- 三个 fixture 行 `include:sandbox-ui`、`include:sandbox-host`、`include:sandbox-worker` 均已启用。
- `smoke` 通过：覆盖 3 个 fixture 的启停、Admin API 的 401/400/200、过滤与排序、单行 toggle、兄弟行隔离、幂等、审计、HMR 客户端同步、原生插件页与 API 一致。
- 手动 API 验证：列表 200、protocol 1、当前 209 行（DSH 核心行 + 沙箱插件行）；fixture 过滤各返回 1 行；无 token 返回 401；`include:sandbox-host` 关闭/开启均返回 `changed:true`、`application:applied`。
- 审计文件已落盘：`/data/dsh-home/logs/plugin-admin-audit-2026-11-30.jsonl`，权限 `600 1000:1000`。

## 2. 本机环境

| 项目 | 值 |
| --- | --- |
| 操作系统 | Windows 主机 |
| Docker Desktop | 28.3.3，Linux containers，x86_64 |
| Docker Compose | v2.39.2-desktop.1 |
| 宿主 Node（仓库内置 runtime） | v24.21.0 |
| 容器内 Node | v24.22.3 |
| 容器内 DSH | 0.2.2-rc.5 |
| 容器内 pnpm | 12.23.0 |
| 沙箱镜像 | `dsh-sandbox:0.2.2-rc.5` |
| 容器名 | `dsh-sandbox-dsh` |
| 端口 | `127.0.0.1:38080 -> 3080/tcp` |
| 数据卷 | `dsh-sandbox-dsh-home` |
| 网络 | `dsh-sandbox-net` |
| 容器安全 | rootfs 只读、`cap_drop: ALL`、`no-new-privileges`、healthcheck |

宿主机 PATH 里没有全局 `node`；本报告的命令使用仓库内置 runtime：

    C:\Users\s0364\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe

如果本机 PATH 里已经有 Node 24，可以直接把命令里的完整路径替换为 `node`。

## 3. 已完成的准备工作

1. 把本地 `main` 的 9 个提交推送到 origin：`9ee72dd..b587d74`。
2. 生成 48 位 hex 的管理 token，保存到两个本地位置：
   - `.cache/sandbox-admin-token.txt`
   - `deploy/sandbox/.env`
3. 把 `deploy/sandbox/.env` 加入该目录的 `.gitignore`；根目录新增 `.gitignore` 忽略 `.cache/`，避免 token 和登录 URL 被误提交。
4. 用 `sandbox.mjs up` 构建镜像并启动容器；容器 healthcheck 通过。
5. 用 `sandbox.mjs smoke` 做浏览器级验收；首次尝试遇到 Docker Desktop 临时 API 500，重试后 PASS。
6. 用 curl + owner cookie 手动验证列表、过滤、401、单行 toggle 和审计。

## 4. 访问方式

- 本机入口：`http://127.0.0.1:38080`
- 登录 URL（带登录 token）保存在 `.cache/sandbox-login-url.txt`；同一容器生命周期内可复用，容器重启或重建后失效。
- 如果容器被 recreate，旧登录 URL 会失效；重新生成：

      $NODE deploy/sandbox/sandbox.mjs url

- Admin API 需要两个条件：
  1. 浏览器先打开登录 URL，拿到 DSH owner session cookie；
  2. 请求头带 `X-Admin-Token`，值等于 `.cache/sandbox-admin-token.txt` 里的 token。

登录后，左侧栏进入「插件」页，可以看到 `Sandbox UI`、`Sandbox Host`、`Sandbox Worker` 三个包；打开包详情后，用行级开关做单行启停。

### 4.1 两个管理入口

- **手动**：登录后进入左侧「插件」页。这里使用的是 DSH owner session，不需要 `X-Admin-Token`；这是产品自带的原生管理页，不是本功能新增的自定义 UI。
- **脚本**：使用 `deploy/sandbox/admin.mjs`，它会先用登录 URL 换 cookie，再带 `X-Admin-Token` 调 API：

      node deploy/sandbox/admin.mjs list --bundle '@local/sandbox-ui'
      node deploy/sandbox/admin.mjs toggle include:sandbox-host off
      node deploy/sandbox/admin.mjs toggle include:sandbox-host on

  浏览器直接打开 `/api/admin/plugins` 会得到 401：这是 JSON API，需要 owner cookie 和 `X-Admin-Token` 请求头，不能当页面访问。

### 4.2 左下角「重新连接中」

这个提示来自 DSH 客户端内置的连接状态组件，文案 key 是 `connection.connecting`，不是插件管理功能，也不是 `sandbox-ui` fixture。容器被 `up`/`smoke`/`lifecycle` 重建或重启后，旧标签页的 owner session 会失效，WebSocket `/api/remote.mux` 可能一直重试并停在「重新连接中」。刷新标签页并用新的登录 URL 即可；用全新浏览器会话测试时，WebSocket 正常建立，不显示该提示。如果没重启容器也持续出现，先抓浏览器 Console 里 `[connection]` 开头的行再排查。

### 4.3 添加插件

沙箱只支持**构建期**安装插件，不支持运行时安装。把包放到 `plugins/` 或 fixture 目录后，在 [Dockerfile](../../deploy/sandbox/Dockerfile) 里加：

    COPY plugins/my-plugin /opt/plugins/my-plugin
    RUN dsh plugin --profile web add file:/opt/plugins/my-plugin --save-exact

然后重新构建并启动：

    node deploy/sandbox/sandbox.mjs up

seed 指纹变化时 entrypoint 会自动备份旧 profile、复制新 seed、恢复 `cordis.patch.yml`。具体示例和 registry 包写法见 [sandbox README](../../deploy/sandbox/README.md) 的 Adding a plugin at build time。

## 5. Admin API 快速验证

先建立 cookie 文件（把登录 URL 变量换成实际值）：

    $token = (Get-Content .cache\sandbox-admin-token.txt -Raw).Trim()
    $login = (Get-Content .cache\sandbox-login-url.txt -Raw).Trim()
    curl.exe -sS -L -c .cache\sandbox-cookies.txt -b .cache\sandbox-cookies.txt $login

列出全部行：

    curl.exe -sS -b .cache\sandbox-cookies.txt -H "X-Admin-Token: $token" http://127.0.0.1:38080/api/admin/plugins

按 bundle 过滤一个 fixture：

    curl.exe -sS -b .cache\sandbox-cookies.txt -H "X-Admin-Token: $token" --get --data-urlencode "bundle=@local/sandbox-ui" http://127.0.0.1:38080/api/admin/plugins

单行关闭（PowerShell 下建议把 JSON 写文件，避免 `--data-raw` 的引号问题）：

    '{"entryId":"include:sandbox-host","enabled":false}' | Set-Content .cache\toggle.json -Encoding ascii -NoNewline
    curl.exe -sS -b .cache\sandbox-cookies.txt -H "X-Admin-Token: $token" -H "Content-Type: application/json" --data-binary "@.cache/toggle.json" http://127.0.0.1:38080/api/admin/plugins/toggle

本次手动验证结果：

| 检查 | 结果 |
| --- | --- |
| `GET /api/admin/plugins` | 200，`ok:true`，`protocol:1`，209 行 |
| `?bundle=@local/sandbox-ui` | 1 行，`enabled:true`，`readOnlyReason:null` |
| 不带 `X-Admin-Token` | 401 |
| `include:sandbox-host` 关闭 | 200，`changed:true`，`application:applied` |
| `include:sandbox-host` 开启 | 200，`changed:true`，`application:applied` |
| 三个 fixture 最终状态 | 全部 enabled |

列表里的 209 行是 DSH 的完整插件 inventory（核心行 + 沙箱插件行）；三个 fixture 是本次验收目标，不是列表的唯一内容。核心/受管行会显示 `readOnlyReason` 为 `management-required` 或 `unaddressable`。

## 6. 验收结果

| 检查 | 证据 | 结果 |
| --- | --- | --- |
| 容器启动 | `dsh-sandbox-dsh` Up，health=healthy | PASS |
| smoke | 3 个 fixture 行开关、Admin API、HMR、原生页 | PASS |
| Admin API 鉴权 | 无 token 401；owner cookie 生效 | PASS |
| 列表协议 | protocol 1，字段完整，排序稳定 | PASS |
| 过滤 | `bundle` 精确过滤每个 fixture 返回 1 行 | PASS |
| 单行 toggle | host 行 off/on，`changed:true`、`application:applied` | PASS |
| 兄弟隔离 | smoke 断言其他 fixture 保持 running | PASS |
| 幂等重复 | smoke 断言同态重复 `changed:false` | PASS |
| 审计 | 日文件 `plugin-admin-audit-2026-11-30.jsonl`，7 条记录，600/1000:1000 | PASS |
| 客户端 HMR | 关闭 UI 行后无整页刷新，重新开启恢复；截图见 §8 | PASS |
| 原生页一致 | smoke 断言原生页与 API 对同一行状态一致 | PASS |

首次 smoke 的失败信息是 Docker Desktop API 返回 500（`containers/.../json`），不是插件断言失败；同一环境立即重试后 PASS，后续未复现。报告保留这个事实，便于排查本机 Docker Desktop 的瞬时问题。

## 7. 审计

- 路径：`/data/dsh-home/logs/plugin-admin-audit-2026-11-30.jsonl`
- 宿主机数据卷：`dsh-sandbox-dsh-home`
- 权限：`600`，owner `1000:1000`
- 格式：每行一个 JSON 对象，包含：
  - `time`（UTC ISO 8601）
  - `event`、`route`
  - `entryId`
  - `from` / `to`
  - `changed`
  - `application`
  - `restartReason`
  - `result`（accepted / failed）
  - `actor`（管理 token 的 SHA-256 前 16 位，不是 token 本身）

查看最近记录：

    docker exec dsh-sandbox-dsh tail -n 5 /data/dsh-home/logs/plugin-admin-audit-2026-11-30.jsonl

审计写入是 best-effort：写盘失败不会回滚已经成功的 toggle，也不会把成功结果改成 500；日文件不自动 prune，保留策略由运维负责。

## 8. 截图

原生插件页（三个 fixture 行）：

![原生插件页](artifacts/plugin-admin-local-plugins.png)

Sandbox UI 面板：

![Sandbox UI](artifacts/plugin-admin-local-ui.png)

截图来自本次 smoke（2026-11-30），路径为 `deploy/sandbox/artifacts/`，已复制到 `docs/acceptance/artifacts/` 作为报告附件。

## 9. 运维命令

在仓库根目录执行。以下用 `$NODE` 表示仓库内置 Node 的完整路径：

    $NODE = 'C:\Users\s0364\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'

| 操作 | 命令 |
| --- | --- |
| 查看状态 | `& $NODE deploy/sandbox/sandbox.mjs status` |
| 查看登录 URL | `& $NODE deploy/sandbox/sandbox.mjs url` |
| 查看日志 | `& $NODE deploy/sandbox/sandbox.mjs logs` |
| 保存全部日志 | `& $NODE deploy/sandbox/sandbox.mjs collect` |
| 重启容器（保留数据卷） | `docker restart dsh-sandbox-dsh` |
| 重新构建并启动 | `& $NODE deploy/sandbox/sandbox.mjs up` |
| 再跑 smoke | `& $NODE deploy/sandbox/sandbox.mjs smoke` |
| 销毁容器/网络/卷 | `& $NODE deploy/sandbox/sandbox.mjs down` |

注意：`down` 会删除 `dsh-sandbox-dsh-home` 数据卷，toggle 状态和审计记录都会丢失；只想重启时用 `docker restart`。

## 10. 已知限制

1. 沙箱没有工作区和模型凭据，无法做真实 chat 会话；HMR 验收以「无整页刷新 + 存储不变」代表会话不受影响。
2. 沙箱带 HMR，实际 toggle 走 `applied`；`restart-required` 只由离线用例覆盖。
3. 审计 append 是 best-effort，日文件不自动 prune。
4. token 轮换没有双 token 重叠，需要 recreate，会产生短时中断。
5. 本机验收未覆盖生产 TLS、Caddy 登录、真实网络、多用户并发、负载和安全测试。
6. 只在 Windows + Docker Desktop Linux 容器上验证；未在 Linux 原生 Docker/CI 上跑。
7. 终端/子进程/PTY/文件上传未做 smoke；只验证了插件页、Admin API 和 HMR。
8. 父票审计里的 `request id (if supplied)` 是条件字段；当前 Admin API 契约没有定义请求 id 头，记录中不出现该字段。

完整的 11 条限制见 `docs/acceptance/plugin-admin-t6.md` §7 和 #15 正文。

## 11. 相关文档

- 本地沙箱说明：`deploy/sandbox/README.md`
- 插件 API 说明：`plugins/dsh-plugin-admin/README.md`
- T2–T5 验收报告：`docs/acceptance/plugin-admin-t6.md`
- 生产集成手册：`docs/runbooks/plugin-admin-production.md`
- 票 #15：https://github.com/Ar1-s/dsh_dev/issues/15

---

报告生成时环境状态：容器 healthy，三个 fixture 全部 enabled，smoke PASS。生产部署未执行。
