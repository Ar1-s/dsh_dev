# 内网 IP 访问下的 TLS/PWA 可行路径（研究笔记）

> 票：[#32](https://github.com/Ar1-s/dsh_dev/issues/32)「内网 IP 访问下的 TLS/PWA 可行路径」· map [#22](https://github.com/Ar1-s/dsh_dev/issues/22)
> 研究日期：2026-11-30 · 基线：`main@6f4d481`（本笔记在 `research/tls-pwa-intranet-ip` 分支）
> 范围：手机经内网 IP 访问 `deploy/sandbox/mobile` 的 Caddy 入口（现为 `tls internal`）。目标：去掉手机手动装根证书，或把手工步骤压到最小。公司 CA 能力待 IT 确认。
> 标记：**[一手]** 官方文档/规范/CABF 原文；**[推断]** 由一手事实直接推出、原文未逐字写；**[未验证]** 需在目标手机/目标网络实测；`needs-info(Nx)` 阻塞于 IT 或真机，不猜。
> 不做：不改产品代码、不碰 `main`、不代替真机验收（本文给出验收清单）。

## TL;DR

- **私有 IP 永远拿不到公网可信证书。** CABF 从 2015-11-11 起禁止给保留 IP/内部名签发公开信任证书 [1]；Let's Encrypt 2025/2026 上线的 IP 证书只覆盖公网 IP、且强制短期（160 小时）[2][16]。`10/8`、`172.16/12`、`192.168/16` 只有两条出路：**私有信任链**（公司 CA 或 Caddy 根 + 设备信任）或**换域名**（公网域名 + ACME，A 记录可指私网）。
- **Caddy 的 internal CA 不能"挂"到公司根下。** 没有这个配置；换成公司 CA 等于换 issuer/证书文件（静态 PEM 或 ACME），不是改一个开关 [11]。
- **手机零手工只有两类来源：** ① 设备管理——iOS 经 MDM/Configurator 分发根证书后自动获得 SSL 信任 [4]，Android 由 DPC/MDM 安装 CA；② 公网信任链——域名 + ACME DNS-01，A 记录放内网 DNS 即可 [3][11]。
- **iOS 手动装根必须再开"证书信任设置"总开关；MDM 分发则免。** 这是现状 README 手工步骤的来源，也是 iOS 侧"去手工"的唯一杠杆 [4]。
- **Android 不能一概而论：** 平台默认让 API 24+ 的 App 不信任用户 CA [7]，但 Chrome 114+ 启用自带 Certificate Verifier，明确"考虑本地管理的证书" [8]。所以 Chrome/PWA 装用户 CA 后大概率可用，必须真机验证；其他 App/WebView 不保证。
- **HTTP 降级不可行：** Service Worker 只在安全上下文存在 [14]，Chrome 的安装条件要求 HTTPS [13]，带 `Secure` 的 cookie 不会随 HTTP 发送 [15]——现有 Caddyfile 第 75 行给所有 cookie 加了 `Secure`，降级后登录直接坏。

### 一句话决策

| 你的条件 | 走哪条 |
|---|---|
| 有公司 CA，能签 IP SAN，有 MDM | **A1：公司 CA + MDM 推根**（手机零操作） |
| 有公司 CA，但只能签 DNS SAN | **A2：内网域名 + 公司 CA + MDM** |
| 没公司 CA，有 MDM | **B1：MDM 推送现有 Caddy 根**（私有根，但手机零操作） |
| 没公司 CA、没 MDM，能拿公网域名 + DNS API | **B2：公网域名 + LE DNS-01 + 拆分 DNS**（公网信任链，手机零操作，入口从 IP 变域名） |
| 以上都不成立 | **B5：维持手动装 Caddy 根**，按 §5 固化步骤与验收 |

## 1. 事实底座

### 1.1 为什么公网 CA 给不了内网 IP

**[一手]** CA/Browser Forum 内部名工作组页面原文：

> on November 11, 2015, the issuance of certificates with a reserved IP address or internal server name is prohibited. On October 1, 2016, all publicly trusted SSL/TLS certificates with an internal name or reserved IP address will be revoked and/or blocked by browser software.

[1] 即：RFC 1918 地址与 `.local` 一类内部名，公开信任 CA 不得签发。

**[一手]** Let's Encrypt 的 IP 证书（2025-01 宣布、2026-01 GA）只解决"公网 IP"：

- IP 地址只能进 SAN，证书强制 `shortlived` profile（160 小时）；"IP address certificates ... must be short-lived" [16]。
- 验证只支持 `http-01` 与 `tls-alpn-01`，"dns-01 ... will not be available because the DNS is not involved in validating IP addresses" [2]。
- 官方用例原文是 "as long as those servers have at least one public IP address available" [2]。

**[推断]** 于是所有内网 IP 入口的证书只能来自私有 CA（公司 CA 或 Caddy internal CA），或者把入口改成有公网证书的名字（域名/隧道）。没有第三条。

### 1.2 公司 CA 签 IP SAN：条件与限制

先分清三层约束：

| 约束层 | 是否适用私有 CA | 依据 |
|---|---|---|
| CABF Baseline Requirements / 398 天 / CT | 否，只约束进 Chrome Root Store 的公开根 | Chrome Root Store FAQ：398 天与 CT 只对 "certificates chaining to roots included in the Chrome Root Store" 生效 [8] |
| Apple 对"被信任证书"的技术要求 | 是，对 user-added / admin-added 根同样生效 | "Requirements for trusted certificates" [5] |
| 公司内部 CA 策略 | 由 IT 决定 | needs-info(N1) |

**[一手]** Apple 对本地安装根所签叶子的硬要求（iOS 13+）[5]：

- TLS 服务器证书必须在 SAN 里放服务器名字；"DNS names in the CommonName ... are no longer trusted"。
- 2019-07-01 之后签发的证书必须含 EKU `id-kp-serverAuth`。
- 有效期 ≤ 825 天；RSA 密钥 ≥ 2048 位；签名算法 SHA-2。
- 398 天上限不适用于用户/管理员添加的根：102028 原文 "This change will not affect certificates issued from user-added or administrator-added Root CAs." [6]

**[未验证]** 关键缺口：Apple 这段只写了"DNS name in SAN"，**没有说 IP SAN 是否接受**。Chrome 侧按 RFC 5280 一般处理（`iPAddress` GeneralName 是标准做法）[8]，iOS 是否接受必须真机测 → `needs-info(N3)`。

**[推断]** 给公司 CA 的证书字段清单（可直接转成模板要求）：

| 字段 | 要求 | 说明 |
|---|---|---|
| SAN | `iPAddress=192.168.x.y`（或 DNS 名） | 与入口完全一致；不要混 IP + 域名 |
| EKU | `serverAuth` | 2019-07-01 后硬要求 [5] |
| KeyUsage | `digitalSignature`（RSA 另加 `keyEncipherment`） | 常规 |
| 有效期 | ≤ 825 天；建议 ≤ 397 天 | 825 是 Apple 文档上限 [5]；397 给未来收紧留余量 |
| 签名 | SHA-256 及以上 | [5] |
| 密钥 | RSA ≥ 2048 或 ECDSA P-256 | [5] 只约束 RSA 下限 |
| 链 | leaf + 中间 CA 一起给 Caddy；根只装设备 | 服务器要发链，设备只信根 |
| 吊销 | CRL/OCSP 是否必需 | 内网设备可能取不到 CRL/OCSP，needs-info(N1) |

**IP 绑定的运维代价别忽略：** DHCP 换地址、双网卡、多网段访问都要重签或加 SAN，证书与入口地址强耦合。一旦改用域名，这些问题消失——这是 A2/B2 的真正优势，不只是"好看"。

### 1.3 设备信任链：三种分发方式

| 方式 | iOS | Android | 手机端手工 | 适用 |
|---|---|---|---|---|
| 手动安装 | 装描述文件 → 设置里再开"完全信任" [4] | 设置 → 安全 → 加密与凭据 → 安装 CA（厂商菜单不同） | 有，iOS 是两步 | 兜底 |
| MDM / Apple Configurator | "automatically trusted for SSL" [4] | DPC/工作资料安装 CA | 无 | 零手工首选 |
| GPO | 不适用（Windows 域内） | 不适用 | — | 桌面端才用 |

**[一手]** Apple 102390 原文：

> Certificate payloads are automatically trusted for SSL when installed with Configurator, MDM, or as part of an MDM enrollment profile.

而手动安装的证书 "not automatically trusted for SSL"，必须去 设置 → 通用 → 关于本机 → 证书信任设置 打开对应根 [4]。**iOS 侧"去手工"的唯一开关就是：要么 MDM，要么用户手动开。**

### 1.4 Android 的两套信任语义

- **平台（App 侧）**：Android 7.0（API 24）起，"Apps that target API Level 24 and above no longer trust user or admin-added CAs for secure connections, by default."；App 要在 Network Security Config 里显式 `<certificates src="user"/>` 才认；Nougat 起设备只信 AOSP 标准化系统 CA [7]。
- **Chrome（浏览器侧）**：Chrome 114 起在 Android 启用自带 Certificate Verifier（115 默认开启），它 "considers locally-managed certificates during the certificate verification process"；TCP TLS 同时考虑"加信"和"去信"，QUIC 只考虑"去信" [8]。

**[推断]** 对内网 IP + 用户 CA 的 PWA 场景：Chrome 走 TCP/HTTP2，Verifier 会认用户装的 CA，因此 SW/PWA 应该可用；但具体"Android 平台把用户 CA 暴露给 Chrome"的实现，FAQ 只列了 Windows/macOS 的存储细节，所以必须真机验证 → `needs-info(N4)`。其他浏览器/WebView 不要假设。

### 1.5 Caddy：现状、能换什么、不能换什么

现状（`deploy/sandbox/mobile/Caddyfile`）：

- `tls internal`（第 12 行）——Caddy 内置本地 CA；叶子默认 12 小时、中间 7 天、根 3600 天（10 年）[11]。仓库验收报告里的根是 "Caddy Local Authority 2026 ECC Root"，有效期到 2036-10-08。
- `default_sni {$DSH_HOST}`（第 5 行）——IP 直连时客户端不发 SNI，靠它选证书。
- 第 75 行给所有 `Set-Cookie` 追加 `Secure`——HTTP 下会失效，见 §1.8。

Caddy 能做的替换 [11]：

| 方式 | Caddyfile | 续期 | 前提 |
|---|---|---|---|
| 静态证书 | `tls /certs/dsh.crt /certs/dsh.key`（PEM，含中间链） | **不自动**；外部续期后 `caddy reload` | CA 能出 PEM、能定期给文件 |
| ACME | `tls { issuer acme { dir https://ca.corp/acme/directory } }` | 自动（到期前 1/3 窗口） | CA 提供 ACME 端点，且支持 IP 标识（RFC 8738）才可用于 IP 站点 |
| 外部签发桥 | `tls { get_certificate http https://ca-bridge.internal/issue }` | 由桥负责，Caddy 握手时取 | 有内部签发服务 |
| Tailscale | Caddy 对 `*.ts.net` 自动使用 Tailscale 证书 | 自动 | 已加入 tailnet |

Caddy **不能**做的：把 `internal` CA 挂到公司根下。`issuer internal { ca <name> }` 仍是在 Caddy 自己的 PKI app 里建 CA；`sign_with_root` 只是让 Caddy 的根直接签叶子，根还是 Caddy 的 [11]。所以"公司 CA 替换 `tls internal`"只有上表四条路，没有"改一行变成公司根"的捷径。

### 1.6 公网域名 + ACME DNS-01 + 私网 A 记录

这是"入口仍在内网，但证书来自公网信任链"的方案。

- **[一手]** DNS-01 只校验 `_acme-challenge.<domain>` 的 TXT，不要求 80/443 入站，也不要求域名解析到公网地址："You can use this challenge to validate domain names whose webservers aren't exposed to the public internet."；但 DNS-01 "cannot be used to validate IP Addresses" [3]。
- **[推断]** 拆分 DNS 的正确做法：
  - 公网权威 zone：只放 `_acme-challenge.dsh.example.com` TXT（CAA 可选），**不要**放指向 `192.168.x.y` 的 A 记录——内网地址不该进公网。
  - 内网 DNS（公司 DNS / dnsmasq）：`dsh.example.com → 192.168.x.y`。
  - 手机在内网时解析到私网 IP；不在内网时解析失败或走 VPN——这是预期行为，不是 bug。
- Caddy 需要带 DNS provider 模块的自定义构建（`dns <provider>` 依赖 caddy-dns 模块）[11]；API token 用环境变量注入，别写进 Caddyfile。
- **[一手]** 证书 90 天，Caddy 自动续；账户/私钥在 Caddy data 卷里，卷丢 = 重新签发（不影响手机，因为根是公网根）。
- **PWA/SW 条件满足：** 入口是公网信任链的 HTTPS，浏览器视为可信源 → 安全上下文成立，SW 可注册、Chrome 安装条件满足（对照 §1.8 的三条失败原因，全部消失）。
- 前置：能拿到一个公网域名 + DNS API 凭据 + 内网 DNS 可加记录 → `needs-info(N5)`。

**[推断] DNS 重新绑定与策略风险（容易被评审追问，先写清）：**

- **不要在公网 zone 里放指向私网地址的 A 记录。** 那会把内网拓扑暴露给任何能查 DNS 的人，也会把"公网名字 → 私网地址"变成 DNS rebinding 的素材（攻击者控制的页面可借你的域名把请求打到内网）。正确做法是拆分 DNS：公网只放 `_acme-challenge` TXT，A 记录只存在于内网解析器。
- **拆分 DNS 依赖内网解析器。** 手机在内网时解析到私网 IP；不在内网时解析失败（或走 VPN）——这是预期。若公司 DNS 不允许加记录，B2 直接不成立。
- **策略风险：** 公网域名要防止过期/被抢注（registrar lock、自动续费）；DNS API token 应只授该 zone 的 TXT 写权限；企业若要求 CAA，需在公网 zone 放允许的 CA；证书透明日志会公开该主机名（对 `dsh.example.com` 通常可接受，但需安全团队点头）。
- **ACME 账户与私钥在 Caddy data 卷里**，卷丢失只是重签，不会导致手机重装根——这是 B2 比私有根省事的地方。

### 1.7 隧道 / VPN 终止 TLS

把 TLS 终止在"有公网证书的入口"上，DSH 在后端走容器网内明文 HTTP。手机侧不需要装任何根。

| 方案 | 手机要装什么 | 证书来源 | 入口形态 | 代价 |
|---|---|---|---|---|
| Tailscale Serve | Tailscale 客户端并登录 tailnet | 自动签发的 `*.ts.net`（LE DNS-01，90 天）[9] | `https://dsh.<tailnet>.ts.net` | 依赖 tailnet；主机名进 CT 公开日志 [9] |
| Cloudflare Tunnel | 无（或 Access 登录） | CF 边缘证书 | 自己的公网域名 | 依赖 CF 账号/域名；流量经 CF |
| 企业 VPN 网关 | VPN 客户端 | 网关域名的公网证书 | 网关下发的内网域名 | 依赖 VPN；网关策略/证书归 IT |

**[一手]** Tailscale：`tailscale serve --https=<port> <target>`，"HTTPS traffic uses an automatically provisioned TLS certificate. By default, the device's Tailscale daemon terminates the HTTPS connection."；代理目标只支持 `http://127.0.0.1` [10]。
**[一手]** Cloudflare Tunnel：`cloudflared` 只发起 "outbound-only connections"，源站可以没有公网 IP，防火墙可只放行出站 [12]。

**[推断]** 共同代价：入口变成域名/端口变化 → **PWA 的 origin 变了**。Service Worker、cookie、localStorage 都按 origin 隔离，已装 PWA 要重装、重新登录；iOS 主屏 App 与 Safari 的 cookie 罐本来就分开（验收报告已记录）。切方案前要算这笔迁移成本。

### 1.8 HTTP 降级的代价（结论：不可行）

1. **没有 Service Worker。** Service Worker API 在 IDL 上标了 `[SecureContext]`（`navigator.serviceWorker`、`ServiceWorkerContainer`）[14]；HTTP 源不是安全上下文，SW 注册直接不存在。没有 SW 就没有离线/缓存/PWA 的核心能力。
2. **Chrome 不给安装入口。** Chrome 安装条件之一是"通过 HTTPS 提供" [13]；HTTP 下没有 `beforeinstallprompt`，Android 上"添加到主屏幕"退化成书签。
3. **登录会坏。** Caddyfile 第 75 行给所有 cookie 加 `Secure`；RFC 6265："the user agent will include the cookie in an HTTP request only if the request is transmitted over a secure channel" [15]。HTTP 下浏览器不发送该 cookie → 每次请求都 401。去掉 `Secure` 则 token 明文过内网（RFC 6265 §8.3 明确这是明文暴露）[15]。
4. iOS Safari 的"添加到主屏幕"在 HTTP 下仍可用，但只是书签：无 SW、无离线、无安装体验。

**[推断]** 唯一还能接受 HTTP 的场景是"纯只读演示、无登录、无上传"，与 DSH 的 token 登录模型冲突。不作为候选方案。

## 2. 决策矩阵

| # | 方案 | 手机端手工 | 手机信任根 | 续期 | 关键前提 | 判定 |
|---|---|---|---|---|---|---|
| A1 | 公司 CA 签 IP SAN + MDM 推根 | 无 | 公司根（MDM 自动可信 [4]） | 取决于 CA（ACME/API/人工） | CA 可签 IP SAN；有 MDM | **首选（CA 可用）** |
| A2 | 公司 CA 只签 DNS SAN + 内网域名 + MDM | 无 | 公司根 | 同上 | 内网 DNS + 域名；CA 可签 DNS | 次选（CA 不支持 IP SAN 时） |
| A3 | 公司 CA + 手动装根 | 装根 + iOS 开信任开关 | 公司根 | 同上 | 无 MDM | 退路（比现状好：续期不再动手机） |
| B1 | MDM 推送现有 Caddy 根 | 无 | Caddy 根 | Caddy 自动（叶子 12h、根 10 年） | 有 MDM 且允许推私有根 | **首选（无公司 CA、有 MDM）** |
| B2 | 公网域名 + LE DNS-01 + 拆分 DNS | 无 | 公网信任链 | Caddy 自动（90 天） | 公网域名 + DNS API + 内网 DNS | **首选（无 MDM、有域名）** |
| B3 | Tailscale Serve | 装 Tailscale 并登录 | `*.ts.net` 公网证书 | 自动（90 天） | 已有 tailnet | 备选 |
| B4 | Cloudflare Tunnel | 无（或 Access） | CF 边缘证书 | 自动 | CF + 域名 | 备选 |
| B5 | 维持手动装 Caddy 根（现状） | 装根 + iOS 开信任开关 | Caddy 根 | Caddy 自动 | 用户愿意操作 | 兜底 |
| — | HTTP 降级 | 无 | 无 | — | — | **不可行**（§1.8） |

## 3. 情形 A：公司 CA 可用

前提（全部需 IT 确认，见 §6）：CA 能签含 IP SAN（或内网 DNS SAN）的 TLS 服务器证书；能自动/半自动续期；根证书能经 MDM 下发。

### A1（推荐）：公司 CA 签 IP SAN + MDM 推根

目标：手机零操作，续期零操作。

1. **IT 侧**：签发 leaf（SAN = 入口 IP，EKU = serverAuth，≤ 397 天），给全链 PEM；根证书进 MDM 的"受信任根"配置（iOS 证书 payload 自动 SSL 可信 [4]；Android 由 DPC 安装）。
2. **仓库侧**：把 `tls internal` 换成静态证书挂载：

   ```caddyfile
   https://{$DSH_HOST}:8443 {
       tls /etc/caddy/company/dsh.crt /etc/caddy/company/dsh.key
       ...
   }
   ```

   `dsh.crt` 必须是 leaf + 中间 CA 的 fullchain；`default_sni {$DSH_HOST}` 保留（IP 直连无 SNI 时靠它选证书）[11]。
3. **续期**：CA 若提供 ACME 且支持 IP 标识，改 `issuer acme { dir ... }` 让 Caddy 自动续；否则外部任务续期后 `caddy reload`（静态证书 Caddy 不自动续）[11]。
4. **验证**：桌面 `openssl s_client -connect <ip>:8443 -servername <ip>` 看链；iOS/Android 真机无警告；SW 注册成功；登录 cookie 正常；做一次续期演练（换 leaf、reload、手机无感）。
5. **风险**：IP 变动要重签；公司根轮换要重推 MDM；iOS 对 IP SAN 的接受度未验证（N3）。

### A2：公司 CA 只签 DNS SAN → 内网域名

- 申请内网域名（如 `dsh.corp.example`），公司 DNS 解析到 `192.168.x.y`；CA 签 DNS SAN 证书；MDM 推根。其余同 A1。
- 好处：IP 变动只改 DNS；证书模板更常规（不少企业 CA 模板默认只给 DNS SAN）。
- 代价：手机必须能解析该内网域名（公司 DNS / VPN DNS）；`DSH_HOST`、`DSH_PUBLIC_URL`、`DSH_TRUSTED_HOST` 全部改成域名；已装 PWA 要重装（origin 变了）。

### A3：公司 CA + 手动装根（无 MDM）

- 手机仍要装一次公司根 + iOS 开信任开关；但之后**证书续期不再碰手机**（叶子换、根不动）。
- 相比现状的收益：现状装的是 Caddy 根（10 年、轮换要重装）；公司根通常有正式轮换流程，且与公司其他内网服务共用一次安装。
- 这是"公司 CA 可用但 MDM 不可用"时的现实退路。

## 4. 情形 B：公司 CA 不可用

### B1（有 MDM）：MDM 推送 Caddy 根

- 把 `.cache/sandbox-root-ca.crt`（Caddy 根）做成 MDM 的受信任根 payload；iOS 自动 SSL 可信 [4]，Android 由 DPC 安装。
- Caddy 继续 `tls internal`，叶子 12 小时自动续，根 10 年；手机不再操作。
- 风险：私有根进 MDM 需要安全团队批准；根轮换（删 `dsh-sandbox-caddy-data` 卷）要重推；Android 上只对认这套信任的客户端有效（Chrome 大概率可以，其他 App 不保证 [7][8]）。

### B2（无 MDM，有公网域名 + DNS API）：LE DNS-01 + 拆分 DNS

- 公网 zone 放 `_acme-challenge` TXT；内网 DNS 放 A 记录；Caddy 用 `issuer acme { dns <provider> }`（需自定义构建）[11]；手机零操作，走公网信任链。
- 入口从 `https://192.168.x.y:8443` 变成 `https://dsh.example.com`（端口可保留 8443，也可借隧道上 443）。
- 前提与坑：DNS API token 权限最小化；公网 zone 不要泄露私网 A；域名到期/续费纳入运维；CAA 可选。
- 这是"没有企业 PKI 也能零手工"的最干净路径，代价是引入公网域名依赖。

### B3（已有 tailnet）：Tailscale Serve

- 手机装 Tailscale 登录；`tailscale serve --https=443 http://127.0.0.1:8443`（Caddy 需监听 loopback 或 Serve 可达的地址）；证书自动，DSH 侧不用改信任模型。
- 代价：入口是 `*.ts.net`，主机名进 CT [9]；手机必须常驻 tailnet；PWA origin 变更需重装。

### B4（有 Cloudflare）：Cloudflare Tunnel

- `cloudflared` 出站连接，公网主机名由 CF 边缘提供证书 [12]；源站可继续 HTTP（容器网内）。
- 代价：流量经第三方；需要 CF 账号与域名；访问控制用 CF Access 或 DSH token。

### B5（兜底）：维持手动装根

按 §5 执行；把"每次换根/换手机"的成本写进运维文档。

## 5. 最小手工步骤（只能手动时）

### iOS

1. 用 Safari/AirDrop/文件 App 打开 `sandbox-root-ca.crt`（或 `.mobileconfig`），安装描述文件（设置 → 已下载描述文件 → 安装）。
2. 设置 → 通用 → 关于本机 → **证书信任设置** → 打开该根的"启用完全信任" [4]。**这一步不做，TLS 仍然报错。**
3. Safari 打开 `https://<host>:8443/login/`，确认无证书警告；登录后"共享 → 添加到主屏幕"。
4. 验证：主屏 App 首次打开需重新登录（独立 cookie 罐，验收报告已记录）；SW 生效后断网应能打开壳。

### Android

1. 把根证书放到手机存储；设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书（厂商菜单名不同，有的在"更多安全设置"）。系统会提示"网络可能被监控"，属预期。
2. Chrome 打开 `https://<host>:8443/login/`，确认无警告；菜单里应出现"安装应用/添加到主屏幕"。
3. 验证：`chrome://serviceworker-internals` 或桌面 DevTools 远程调试确认 SW 已注册；重启手机后信任仍在；其他浏览器/App 不保证（§1.4）。

### 验收清单（两平台通用）

- [ ] 证书链完整（leaf + 中间），SAN 与入口完全一致。
- [ ] 手机浏览器无证书警告。
- [ ] Service Worker `activated`，离线壳可打开。
- [ ] 登录 cookie 正常（`Secure` 存在且 HTTPS 下发送）。
- [ ] 换一张新 leaf（模拟续期）后手机无操作仍正常。
- [ ] 换 IP（IP SAN）或换 DNS（域名）后的操作路径已写入运维文档。

## 6. IT 提问清单

| # | 问题 | 为什么决定方案 |
|---|---|---|
| 1 | 公司是否有企业 CA（AD CS 或其他）？根证书是否已在员工设备上？ | 决定 A 类方案是否存在 |
| 2 | 该 CA 能否签发含 **IPv4/IPv6 SAN** 的 TLS 服务器证书？模板是否允许请求方指定 SAN？ | A1 的前提；不少模板默认只给 DNS SAN |
| 3 | 证书是否含 EKU serverAuth？有效期上限多少？ | Apple 硬要求 ≤ 825 天、EKU [5] |
| 4 | 续期是否可自动化：ACME 端点 / 签发 API / SCEP / 自动注册 / 只能人工？ | 决定 Caddy 用 `issuer acme`、`get_certificate http` 还是静态 + reload [11] |
| 5 | 私钥如何产生与保护？能否导出 PEM（cert + key + 链）给容器挂载？ | Caddy 在容器里，需要文件或 ACME |
| 6 | 是否有 MDM（Intune/Jamf/其他）？能否推送受信任根证书？iOS 是否 supervised？Android 是否 work profile/device owner？ | 决定"零手工"能否成立（A1/B1） |
| 7 | MDM 能否在 Android 上安装用户 CA（DPC）？ | Android 零手工的关键 |
| 8 | 内网 DNS 是否可加记录？能否申请内网域名（如 `dsh.corp.example`）？ | A2 的前提 |
| 9 | 是否可支配一个公网域名及其 DNS API（用于 ACME DNS-01）？ | B2 的前提 |
| 10 | 是否有 VPN / Tailscale / Cloudflare 等隧道设施可用？ | B3/B4 的前提 |
| 11 | 安全政策：是否允许内网服务使用私有根/公司根？是否要求 CT、CRL/OCSP、最短有效期？ | 可能直接否掉私有根或长期证书 |
| 12 | 根轮换/应急流程：谁批准、多久一次、如何重推设备？ | 决定 B1/B5 的长期成本 |

## 7. needs-info 清单

| ID | 待确认 | 归属 | 阻塞什么 | 当前处理 |
|---|---|---|---|---|
| N1 | 公司 CA 是否存在、能否签 IP SAN、能否自动续期（ACME/API） | IT | A1/A2/A3 全部 | 不猜；先按 B 线准备 |
| N2 | 是否有 MDM、能否推根、Android 能否装 CA | IT | 所有"零手工"路径 | 不猜；问卷第 6/7 条 |
| N3 | iOS 是否接受 IP SAN 证书 | 真机 | A1/B1 的 IP 形态 | 不接受则退 A2/B2（域名） |
| N4 | Android Chrome 对用户 CA 的实际信任（目标机型/版本） | 真机 | Android 手动/B1 | 用 `chrome://certificate-manager` + 真机验收 |
| N5 | 内网 DNS / 公网域名 / DNS API 的可支配性 | IT | A2/B2 | 不猜；问卷第 8/9 条 |

## 8. 建议执行顺序

1. **本周（不依赖 IT）**：完成一次现状真机基线验收（手动装 Caddy 根），记录 iOS/Android 的实际行为——这同时是 N3/N4 的第一手数据；把 §6 问卷发出。
2. **IT 回答后**：
   - CA 可签 IP SAN + MDM → A1；CA 只签 DNS SAN → A2；有 MDM 无 CA → B1。
   - 都没有但能拿域名 → B2；已有 tailnet → B3；有 CF → B4。
   - 全不成立 → B5，按 §5 固化。
3. **切换窗口**：origin 变化（IP → 域名/端口）会导致 PWA 重装与重新登录，提前通知使用者；Caddy 改完先 `caddy validate` 再 `caddy reload`（reload 会断开 WebSocket，见既有研究笔记 §2.3）。
4. **回归**：§5 验收清单 + 一次续期演练 + 一次地址变更演练。

## 9. 参考来源

1. CA/Browser Forum, "Internal Names" — https://cabforum.org/working-groups/server/internal-names/
2. Let's Encrypt, "Issuing our first IP address certificate"（2025-07-01）— https://letsencrypt.org/2025/07/01/issuing-our-first-ip-address-certificate
3. Let's Encrypt, "Challenge Types"（更新于 2026-02-12）— https://letsencrypt.org/docs/challenge-types/
4. Apple, "Trust manually installed certificate profiles in iOS, iPadOS, and visionOS"（102390）— https://support.apple.com/en-us/102390
5. Apple, "Requirements for trusted certificates in iOS 13 and macOS 10.15"（103769）— https://support.apple.com/en-us/103769
6. Apple, "About upcoming limits on trusted certificates"（102028）— https://support.apple.com/en-us/102028
7. Android Developers Blog, "Changes to Trusted Certificate Authorities in Android Nougat"（2016-07-07）— https://android-developers.googleblog.com/2016/07/changes-to-trusted-certificate.html
8. Chromium, "Chrome Root Store FAQ"（更新于 2025-11-14）— https://chromium.googlesource.com/chromium/src.git/+/refs/heads/main/net/data/ssl/chrome_root_store/faq.md
9. Tailscale, "Enabling HTTPS" — https://tailscale.com/docs/how-to/set-up-https-certificates
10. Tailscale, "tailscale serve" — https://tailscale.com/docs/reference/tailscale-cli/serve
11. Caddy, "tls (Caddyfile directive)" — https://caddyserver.com/docs/caddyfile/directives/tls
12. Cloudflare, "Cloudflare Tunnel" — https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/
13. web.dev, "Install criteria"（更新于 2024-09-19）— https://web.dev/articles/install-criteria
14. W3C, "Service Workers" Editor's Draft（2026-11-23）— https://w3c.github.io/ServiceWorker/
15. RFC 6265, "HTTP State Management Mechanism" — https://www.rfc-editor.org/rfc/rfc6265
16. ISRG, "IP address and six-day certificates generally available"（2026-01-15）— https://isrg.org/post/ip-and-6day-general-availability/
17. 仓库内既有材料：`research/intranet-https-auth.md`（Caddy/认证/上传链路细节）；`docs/acceptance/mobile-pwa-2026-11-30.zh.md`（现状验收与未完成项）

## 附：与现状的差异（一句话）

现状是"手动装 Caddy 根 + iOS 开信任开关"；本笔记把可去掉手工的路径收敛为 **MDM 推根** 与 **公网域名 + ACME** 两条，其余都是兜底，并确认 Caddy internal CA 无法挂到公司根下。
