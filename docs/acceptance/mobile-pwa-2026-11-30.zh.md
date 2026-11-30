# 手机 / PWA 内网入口：本机验收报告

- 日期：2026-11-30（Asia/Shanghai）
- 仓库：`Ar1-s/dsh_dev`，分支 `main`
- 基线：`22e70e4`（`feat(sandbox): add admin CLI and document operations`）
- 范围：局域网 / VPN 内的可安装 PWA 入口；**不包含公网入口、生产部署、多用户**
- 结论：实现完成并在本机 Docker 验证；手机实际安装仍需在手机上信任根证书后做一次人工验收

## 1. 交付内容

| 组件 | 作用 |
| --- | --- |
| `deploy/sandbox/mobile/` | 登录页、安装说明、manifest、service worker、图标 |
| `deploy/sandbox/mobile/Caddyfile` | TLS 终止、静态资源、反向代理、`Set-Cookie` 补 `Secure` |
| `deploy/sandbox/compose.mobile.yml` | 独立的 `dsh-sandbox-mobile` 项目，仅绑定一个 LAN/VPN 地址 |
| `deploy/sandbox/entrypoint.sh` | 可选 `DSH_PUBLIC_URL` / `DSH_TRUSTED_HOST`，传给 DSH |
| `deploy/sandbox/sandbox.mjs` | `mobile` / `mobile-url` / `mobile-cert` / `mobile-status` / `mobile-logs` / `mobile-down` |
| `deploy/sandbox/test/mobile.test.mjs` | manifest、SW、Caddyfile、compose 隔离、登录页不留 token 的离线断言 |

设计边界：

- 基础沙箱仍然只在 `127.0.0.1:38080` 提供 HTTP，不把 DSH 的 3080 发布到 LAN。
- Caddy 只在 `DSH_LAN_IP:8443` 监听，不映射 80/443，不做公网端口映射。
- Caddy 使用内部 CA 签发证书；手机必须安装并信任根证书。
- Caddy 保留原始 `Host`，DSH 用 `--trusted-host` 接受该 authority；跨站 `Origin` 仍被 DSH 的 `/api` 栅栏拒绝。
- PWA 的 `start_url` 是 `/login/`，已登录用户自动跳转；iOS 主屏幕 Web App 使用独立 cookie jar，安装后需再登录一次。

## 2. 本机环境

| 项目 | 值 |
| --- | --- |
| 操作系统 | Windows 主机 |
| Docker Desktop | 28.3.3，Linux containers，x86_64 |
| 宿主 LAN IP | `10.10.36.165`（WLAN；另有 192.168.4.99 / 192.168.3.169） |
| 基础沙箱 | `dsh-sandbox-dsh`，`127.0.0.1:38080 -> 3080/tcp` |
| Caddy | `caddy:2.10-alpine`，digest `sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d` |
| PWA 入口 | `dsh-sandbox-caddy`，`10.10.36.165:8443 -> 8443/tcp` |
| 根证书 | `.cache/sandbox-root-ca.crt`，Caddy Local Authority 2026 ECC Root |

## 3. 启动方式

```powershell
# 自动检测 LAN IP（优先 10.x，再 192.168.x）
node deploy/sandbox/sandbox.mjs mobile

# 或显式指定
$env:DSH_LAN_IP = '10.10.36.165'
$env:DSH_HOST = '10.10.36.165'
node deploy/sandbox/sandbox.mjs mobile
```

`mobile` 会：

1. 用 `DSH_PUBLIC_URL=https://<host>:8443` 和 `DSH_TRUSTED_HOST=<host>` 重建基础 DSH；
2. 启动 Caddy，等待 HTTPS 健康检查；
3. 把根证书导出到 `.cache/sandbox-root-ca.crt`；
4. 打印 `https://<host>:8443/?token=...`、登录页和安装页。

管理命令：

```powershell
node deploy/sandbox/sandbox.mjs mobile-url
node deploy/sandbox/sandbox.mjs mobile-cert
node deploy/sandbox/sandbox.mjs mobile-status
node deploy/sandbox/sandbox.mjs mobile-logs
node deploy/sandbox/sandbox.mjs mobile-down
node deploy/sandbox/sandbox.mjs down   # 先停 Caddy，再删基础项目
```

## 4. 本机验收结果

### 4.1 HTTPS / 认证 / PWA 资源

实际执行的 12 项检查全部通过：

| 检查 | 结果 |
| --- | --- |
| 无 cookie 访问 `/` | 302 → `/login/` |
| 登录页 | 200，`Cache-Control: no-store` |
| 安装说明页 | 200 |
| `/manifest.webmanifest` | 200，`application/manifest+json` |
| `/sw.js` | 200，`Service-Worker-Allowed: /` |
| 512 图标 | 200，`image/png` |
| token 交换 | 303 `Location: ./` |
| Set-Cookie | `HttpOnly` + `SameSite=Strict` + **`Secure`** |
| 带 cookie 访问 `/` | 200 |
| 带 cookie + 正确 Origin 访问 admin API | 401 `admin-token-invalid`（说明已通过 DSH 信任栅栏，只缺 admin token） |
| 正确 cookie + 错误 Origin | 403（跨站栅栏生效） |
| 无 cookie 访问 admin API | 401 |

TLS 证书链：

- 服务器发送 leaf + intermediate；
- 用导出的根证书验证：`Verify return code: 0 (ok)`；
- leaf 的 SAN 为 `IP Address:10.10.36.165`；
- 根证书有效期至 2036-10-08。

### 4.2 离线测试

```powershell
node --test deploy/sandbox/test/*.test.mjs plugins/dsh-plugin-admin/test/*.test.mjs
```

结果：**70/70 pass**（原 65 项 + 5 项 mobile/PWA 断言）。

### 4.3 浏览器级探测

用 `dsh-sandbox-smoke` 镜像里的 Chromium 以 430x932 视口访问：

- 登录页正常渲染（[mobile-login.png](artifacts/mobile-login.png)）；
- manifest 请求 200，内容包含 `start_url=/login/`、`display=standalone` 和 192/512/maskable 图标；
- 使用 token 后进入工作区，标题为 `DeepSeek Harness`，页面显示 workspace `storages`（[mobile-app.png](artifacts/mobile-app.png)）。

注意：该探测容器用 `ignoreHTTPSErrors` 跳过证书校验，但 Chromium 仍拒绝在未信任证书的源上注册 service worker，因此探测里 SW 注册超时。这不代表 Caddy/资产配置错误；在手机上安装并信任根证书后，SW 才会注册，安装提示才会出现。**手机实际安装是本报告唯一未在本机完成的人工验收项。**

## 5. 功能验收点（手机端）

1. **证书**：手机安装 `.cache/sandbox-root-ca.crt` 并信任；用浏览器打开 `https://<host>:8443/login/` 不应有证书警告。
2. **登录**：输入 `mobile` 打印的 token；成功后进入工作区，刷新仍保持登录。
3. **安装**：Android Chrome 出现“安装应用 / 添加到主屏幕”；iOS Safari 分享 → 添加到主屏幕。
4. **独立窗口**：从主屏幕图标打开时没有地址栏，启动页是 DSH 登录页；已登录则直接进入工作区。
5. **设置与插件**：进入原生“插件”页，确认沙箱 fixture 与 admin 插件正常显示；行级启停仍然可用。
6. **安全边界**：错误 Origin 的 admin API 请求返回 403；无 cookie 的 API 请求返回 401；不要把 token 或入口发给无关的人。
7. **断线恢复**：重建容器后旧标签页可能停在“重新连接中”；重新运行 `mobile-url` 并打开新链接即可。

## 6. 已知限制

- 手机必须能访问 `DSH_LAN_IP:8443`；只连公网、没有 VPN 到内网时不可用。
- IP 模式依赖 Caddy `default_sni`；如果改用内网域名（如 `dsh.lan`），需要内网 DNS/VPN DNS 能解析，并且不要在证书里混用 IP 和域名。
- Caddy 关闭了 admin API；修改 `Caddyfile` 后需要重启 `dsh-sandbox-caddy` 生效。`mobile` 负责启动/健康检查，不保证重载一个已经在运行的 Caddy 配置；仅改挂载文件不会自动重载。
- Caddy 镜像的 `/usr/bin/caddy` 带 `cap_net_bind_service` 文件能力；compose 显式保留该 capability，并保持 `cap_drop: ALL` 的其余限制。
- 根 CA 存在 `dsh-sandbox-caddy-data` 卷中；`mobile-down` 不会删除它。若要轮换根证书，删除该卷后重新 `mobile`，手机需重新信任。
- DSH 是单用户实例；共享 token/入口等于共享同一身份和会话。
- 生产环境未部署；生产入口仍按 `docs/runbooks/plugin-admin-production.md` 和 v1 规格的 Caddy 方案单独执行。