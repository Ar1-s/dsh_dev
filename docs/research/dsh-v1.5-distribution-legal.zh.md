# DSH v1.5 发行授权、品牌与签名：决策 memo

> 日期：2026-12-02 取证，2026-12-03 整理
> 对象：官方 DeepSeek Harness Desktop **0.2.2-rc.5**（Windows x64，Electron，构建 commit 3f85d88）
> 性质：子代理 license-prep 为 wayfinder 票 **#45**（map **#37**）准备的证据与选项 memo。**这不是法律意见**，未做法律审查，也不替用户做决定；文中“风险等级”是工程/合规判断，不是合法性判定。
> 范围：厂内非技术同事、Windows 10/11 x64、普通用户权限、按用户安装、安装包可离线拷贝；map #37 的硬约束是**不改 asar**。
> 证据约定：resources/app.asar!/path:line 指安装目录内 asar 条目；LICENSE:5-13 指官方仓库 LICENSE 的行号；“本机”指取证机器 C:/Users/s0364。

## 0. 结论速览

| 问题 | 证据结论 | 对 #45 的含义 |
|---|---|---|
| MIT 是否允许再分发/修改？ | MIT 明示授予 use、copy、modify、merge、publish、distribute、sublicense、sell 的权利，条件是保留版权与许可声明（LICENSE:5-13）。 | **代码著作权层面不禁止再分发**；但 MIT 不授予商标权，也不覆盖第三方组件。 |
| 官方安装包是不是“一个 MIT 作品”？ | 不是。安装包聚合了 DSH 自有 MIT 代码、Electron/Chromium、Node/pnpm/Python、LibreOffice kit（MPL-2.0）、Anthropic Claude Code payload（SEE LICENSE）等。 | **不能只用一句“MIT”概括整个安装包**；再分发要逐项满足通知/源码义务。 |
| 能否用 DeepSeek 品牌分发？ | 官方指南允许描述性说明“基于 DeepSeek Harness 构建”，建议项目名用缩写 **DSH**；明确要求避免把完整“DeepSeek Harness”当项目名（BRAND_GUIDELINES.zh.md:7-10）。用户协议 4(2) 还明确禁止未经许可使用 DeepSeek 商标/品牌特征。 | **不能把“DeepSeek Harness”当作我们发行版的名字**；带官方名称/图标重打包风险最高。 |
| 未修改官方安装包 + profile overlay 可行吗？ | 技术可行；能保留官方 EV 签名与 SmartScreen 声誉；安装后改名 app-update.yml 可关闭 nightly 自动更新（map #37 已定）。 | **推荐 A+D 组合（仅厂内）**；但“再分发”本身仍需法务确认 ToS/第三方。 |
| 重打包并保留 DeepSeek 品牌可行吗？ | 技术可行，但任何字节改动都会使官方签名失效，必须用自己的证书重签；发布者变成我们，应用却仍显示 DeepSeek 品牌。 | **除非拿到 DeepSeek 书面许可 + 法务签核，否则不做 B。** |
| 去品牌/改名可行吗？ | MIT 允许改名/修改，但 map 硬约束“不改 asar”，改名需要重建 shell/安装器，工作量大。 | **v1.5 不做 C**；作为外部发布/长期方案另开票。 |
| 签名怎么选？ | 官方安装包已有 DeepSeek EV 签名；自建 wrapper 若无证书会触发 SmartScreen。OV 约 3,488 元/年，EV 约 5,880 元/年；**EV 已不再绕过 SmartScreen**。 | **优先保留官方签名；若签名 wrapper，选 OV，不买 EV 溢价。** |
| 最大不确定性？ | ToS 对“再分发官方安装包”的授权范围、商标默示许可、Anthropic payload 条款，均无明确公开答案；官方 Discussion #2309 未回复。 | **需要法务书面意见/DeepSeek 书面许可；memo 只给选项与风险分级。** |

## 1. 本 memo 回答什么、不回答什么

### 1.1 #45 的问题

#45 原文要求回答：

- v1.5 能否再分发官方 DeepSeek Harness 安装包（MIT 代码 + DeepSeek 品牌/EV 签名 + nightly 更新）？
- 安装后应用叫什么、用什么图标、发布者写谁？
- 有没有代码签名证书；没有的话是否接受未签名 + SmartScreen 提示？
- 明确内部使用/外部发布的边界；若不能再分发，底座退回自建壳（另开票）。
- 定应用名、图标、关于页措辞（含 MIT 归属）、发布者名称。
- 定签名方案：企业证书 / 自签+白名单 / 接受未签名。
- 产出一页决策记录，回填 map Notes 与 spec 票。

### 1.2 map #37 已固定的方向

- 底座：官方 DeepSeek Harness Desktop **0.2.2-rc.5**（Electron，MIT 代码，runtime 自带 node/pnpm/python）。
- **不改 asar 是硬约束**；UI 优先 profile 级 cordis.patch.yml。
- 关闭官方 nightly 自动更新，v1.5 随安装包手动升级；走安装器层删除/改名 resources/app-update.yml。
- 目标机器：厂内非技术同事、Windows 10/11 x64、按用户安装、普通用户权限。
- 安装包可离线拷贝，运行时可以联网调模型 API。

### 1.3 本 memo 不回答

- 不判断“再分发一定合法/一定违法”；这需要执业律师结合主体、地域、分发范围出书面意见。
- 不评估模型服务/API Key 的数据合规、隐私政策、出口管制；这些另开合规评审。
- 不设计自建 Electron 壳的完整方案；若 A/B 被否决，按 #45 要求另开票评估 C。
- 不运行官方安装器、不改真实用户 profile；证据来自只读检查与官方文档。

## 2. 事实基线：官方包、许可证与品牌文件

### 2.1 官方安装包与签名

取证对象：

- 安装器：C:/Users/s0364/Downloads/deepseek-harness-0.2.2-rc.5-win-x64.exe
  - 299,593,552 字节
  - SHA256：013E28BC8C714749331308386D814108336851914D243AA6BCFD14DE1AB30923
  - Get-AuthenticodeSignature：**Status Valid**（“签名已通过验证”）
- 已安装主程序：C:/Users/s0364/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe
  - 246,341,104 字节
  - SHA256：96062A66A78BAA8A4E8DDBF16F21057F9719043C37C8DE8C05D04FA062D3029A
  - Get-AuthenticodeSignature：**Status Valid**

两者的签名者与证书相同：

| 项 | 值 |
|---|---|
| Signer | CN="Hangzhou DeepSeek Artificial Intelligence Co., Ltd.", O=同名, L=Hangzhou, S=Zhejiang, C=CN, SERIALNUMBER=91330105MACPN4X08Y, OID.2.5.4.15=Private Organization |
| Issuer | CN=GlobalSign GCC R45 EV CodeSigning CA 2020, O=GlobalSign nv-sa, C=BE |
| Serial | 79063838CACE305DCF51D44D |
| Thumbprint | 84032578657219876E273E0D1BD303CFE1B82E6F |
| NotBefore | 2026-08-31 16:49:44 |
| NotAfter | 2027-09-01 16:49:44 |
| Timestamp | CN=DigiCert SHA256 RSA4096 Timestamp Responder 2026 1, O=DigiCert, Inc., C=US |

已安装主程序的 VersionInfo：

- FileVersion：0.2.2-rc.5
- ProductVersion：0.2.2.0
- ProductName：DeepSeek Harness
- CompanyName：Hangzhou DeepSeek Artificial Intelligence Co., Ltd.
- LegalCopyright：Copyright © 2026 DeepSeek Harness
- FileDescription：DeepSeek Harness

**含义（工程事实，不是法律结论）：**

- 官方安装器与主程序是 **DeepSeek 的 EV 代码签名**，证书链到 GlobalSign，时间戳由 DigiCert 提供。
- Authenticode 覆盖的是**这些字节**。只要重打包、改安装脚本、改 resources 内容，签名就会失效；不能把 DeepSeek 的签名“保留”到修改后的包上。
- 未修改的官方二进制在 Windows 上显示发布者为 Hangzhou DeepSeek；如果由我们重签，发布者会变成我们公司，而不是 DeepSeek。

官方签名 runbook（仓库 apps/desktop/windows-signing/README.zh.md）也印证了这套做法：

- Windows 打包使用公开 EV 叶证书 .cer + SafeNet 兼容 SignTool + 私钥容器 + Token PIN。
- 私钥留在 USB Token，不提交 Git。
- 每个产物交给 scripts/windows-sign.cmd，参数含 /f、SafeNet /kc、/csp "eToken Base Cryptographic Provider"、SHA-256。
- 随后隔离副本做 DigiCert SHA-256 RFC 3161 时间戳，最多 3 次。
- “未签名产物仍不能发布上传”；本地 --unsigned 模式只用于测试。
- publisherName 由证书 CN/O/C 生成，允许续期不固定指纹。

### 2.2 安装包里到底有什么许可文件

安装根目录 C:/Users/s0364/AppData/Local/Programs/DeepSeek Harness 只看到：

- LICENSE.electron.txt（1,096 字节）
- LICENSES.chromium.html（20,477,229 字节）
- 7zip-installer-COPYING.txt（27,032 字节）
- 7zip-installer-LICENSE.txt（6,341 字节）
- DeepSeek Harness.exe、Uninstall DeepSeek Harness.exe、chrome_*.pak、dll、locales、resources、version（6 字节）

**安装根目录没有 DSH 自身的 LICENSE，也没有 THIRD_PARTY_NOTICES.md。**

resources 目录：

- app.asar：209,083,008 字节
- app.asar.unpacked
- runtime
- default_app.asar：110,862 字节
- elevate.exe：118,256 字节
- icon.png：128,820 字节
- tray.ico：15,698 字节
- app-update.yml：306 字节

asar 内部检查结果：

- 包内**没有**根 /LICENSE，也**没有** /THIRD_PARTY_NOTICES.md。
- MIT LICENSE 实际位于：
  resources/app.asar!/dsh/node_modules/@deepseek-ai/dsh/LICENSE
  - 第 1 行：MIT License
  - 第 3 行：Copyright (c) 2026 DeepSeek
  - 第 5-13 行：授权与“通知须包含在所有副本/实质部分”的条件
  - 第 15-21 行：AS IS 免责
- resources/app.asar!/dsh/package.json：name @deepseek-ai/dsh，version 0.2.2-rc.5，license MIT，repository github.com/deepseek-ai/deepseek-harness，directory apps/cli。
- resources/app.asar!/package.json：
  - name @deepseek-ai/dsh-desktop
  - version 0.2.2-rc.5
  - private true
  - license MIT（第 6 行）
  - author Hangzhou DeepSeek（第 7-9 行）
  - dshDesktopAppId com.deepseek.dsh（第 19 行）
  - dshDesktopUpdateChannel nightly（第 20 行）
  - update origin https://harness.deepseek.com（第 21-27 行）
  - dshBuildCommit 3f85d888b1297107937d9bd5b853f7e733e179a4，dirty false
- app.asar.unpacked 顶层只有 dsh；其中有 @deepseek-ai/libreoffice-kit/LICENSE 与 NOTICE，以及 koffi/base64-js 等原生依赖的 LICENSE。
- resources/runtime 下有 node、pnpm、python 各自的 LICENSE。
- 包内有大量逐包 LICENSE/NOTICE，但**没有聚合的 THIRD_PARTY_NOTICES.md**；不要用“几百个 license 文件”代替逐项合规。

**含义：**

- MIT 文本确实随包存在（在 asar 深处），字面上“副本包含通知”可能成立；但终端用户看不到，且第三方 notices 缺失。
- 再分发时，建议在安装器旁/安装目录额外放 **LICENSE-DSH.txt**（完整 MIT）与 **THIRD_PARTY_NOTICES.md**；不要依赖 asar 深处的那份。
- LibreOffice kit 是 MPL-2.0，另有源码可获得性义务；不能只用 MIT 文本覆盖。

### 2.3 官方仓库的 LICENSE 与 notices

官方仓库：https://github.com/deepseek-ai/deepseek-harness

LICENSE（https://github.com/deepseek-ai/deepseek-harness/blob/master/LICENSE）：

    第 1 行：MIT License
    第 3 行：Copyright (c) 2026 DeepSeek
    第 5-13 行：Permission is hereby granted, free of charge, ... to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies ...
    第 11-13 行：The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
    第 15-21 行：THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND ... IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE ...

仓库根另有：

- BRAND_GUIDELINES.md / BRAND_GUIDELINES.zh.md
- SAFETY.md / SAFETY.zh.md
- THIRD_PARTY_NOTICES.md
- README（写明 MIT + 第三方依赖见 THIRD_PARTY_NOTICES.md）

THIRD_PARTY_NOTICES.md 的关键行（https://github.com/deepseek-ai/deepseek-harness/blob/master/THIRD_PARTY_NOTICES.md）：

- 第 6 行：“DeepSeek Harness is licensed under [MIT](LICENSE). It depends on the third-party software listed below. Each project remains under its own license; nothing in this file changes those terms.”
- 第 43 行：@anthropic-ai/claude-agent-sdk → “SEE LICENSE IN README.md”。
- 第 48 行：@deepseek-ai/libreoffice-kit → MPL-2.0。
- 第 207 行：“The project owner authorizes distribution of every version of the official @anthropic-ai/claude-agent-sdk package and the official Claude Code CLI/platform payloads that each version declares through optionalDependencies. This identity-scoped authorization does not classify their declared terms as permissive and does not cover any unrelated runtime package; version, declared-license, and payload-set changes still require the ordinary dependency, lockfile, compatibility, terms, and notices review.”
- 第 213-220 行：各平台 claude-agent-sdk 包 → “SEE LICENSE IN LICENSE.md”。
- 第 225 行：LibreOffice kit 各包声明 MPL-2.0，“remains outside the permissive-license allowlist”。
- 第 227 行：kit 仓库 https://github.com/deepseek-ai/dsh-libreoffice-kit 提供对应源码 pin/修改/构建说明；“Recipients must have access to those corresponding sources and notices.”

**含义：**

- 官方安装包是 **MIT 代码 + 大量第三方组件**的聚合；MIT 只覆盖 DSH 自有代码。
- Anthropic Claude Code payload 的授权语句是 DeepSeek 的“identity-scoped authorization”，**不能假定自动传递给我们的再分发**；需要单独核对条款。
- LibreOffice kit 的 MPL-2.0 要求接收者能取得对应源码与 notices；THIRD_PARTY_NOTICES 必须随包提供。
- 官方安装包本身不带聚合 notices，这一项是再分发的**明确缺口**。

### 2.4 用户协议与品牌规范

#### 用户协议

《DeepSeek Harness 用户协议》中文版：

- https://www.deepseek.com/harness/terms-of-use/
- 更新日期 2026-09-20，生效日期 2026-09-27；运营主体杭州深度求索。
- 英文版：https://www.deepseek.com/en/harness/terms-of-use/

关键条款：

- 第一部分第 3 条（使用规范）第 (1) 项：
  “依据本协议，我们授予您一项可撤销的、不可转让的和非独占地合法使用本产品及相关服务的权利。本协议未明示授权的其他一切权利仍由深度求索保留，您在行使该些权利前须另行获得深度求索的书面许可。”
- 第一部分第 4 条（知识产权）第 (1) 项：
  “深度求索为本服务的开发、运营主体，对本服务（包括但不限于软件、技术、程序、代码、模型权重、用户界面、网页、文字、图表、版面设计、商标、电子文档等）享有法律法规允许范围内的全部权利……但相关权利人依照法律规定或协议的约定应享有权利（如输入与输出，开源协议的授权）的除外。”
- 第一部分第 4 条（知识产权）第 (2) 项：
  “未经我们许可，请不要擅自使用本产品相关的包括但不限于“深度求索”、“DeepSeek”、“DeepSeek Harness“等在内的任何商标、服务标记、商号、域名、网站名称、公司徽标 (LOGO)、URL或其他显著品牌特征等，不得将本条款前述标识以单独或结合任何方式展示、使用或申请注册商标、进行域名注册等，也不得实施向他人明示或暗示有权展示、使用、或其他有权处理该些标识的行为。”

**含义（需法务判断）：**

- 3(1) 把授权限定为“可撤销、不可转让、非独占”，并保留未明示权利；再分发是否落在“使用本产品及相关服务”的授权范围内，文本没有明确说“允许再分发”。
- 4(1) 明确把“开源协议的授权”排除在 DeepSeek 的权利主张之外；这支持“MIT 代码按 MIT 走”，但不等于商标/第三方也放开。
- 4(2) 对商标/品牌特征的使用限制非常宽；内部再分发是否构成“展示、使用”或“明示/暗示有权处理”，需要法务结合场景判断。
- 通用 DeepSeek 用户协议 6.1/6.2 也有类似商标限制；Harness 专门协议更直接，引用时以专门协议为主。

#### 品牌规范

https://github.com/deepseek-ai/deepseek-harness/blob/master/BRAND_GUIDELINES.zh.md

- 第 7 行：“在项目的描述性文字中，您可以使用“DeepSeek Harness”真实、准确地说明您的项目与 DeepSeek Harness 的关系，例如“基于 DeepSeek Harness 构建”或“兼容 DeepSeek Harness”等。这类说明符合许可证的要求。”
- 第 8 行：建议项目名使用缩写 **“DSH”**。
- 第 9 行：“在项目命名时，请避免直接使用完整的 **“DeepSeek Harness”** 商标。**“DeepSeek Harness”** 是深度求索公司的注册商标，未经授权用于项目名，容易引发用户的误解和混淆……同时，也可能涉及商标侵权行为。”
- 第 10 行：“避免在宣传或展示时，以容易引起误解的方式使用官方品牌素材，以免让用户产生官方背书、合作或授权等不实印象。”
- 第 12 行：对不符合规范的情况可能联系相关方调整。

**含义：**

- 描述性使用（“基于 DeepSeek Harness 构建”）是官方明确允许的。
- 产品名/项目名不要用完整的“DeepSeek Harness”；用“DSH”更安全。
- 不要把官方图标/名称用得像“官方厂内版”；这类暗示背书的风险最高。

#### 社区先例

GitHub Discussion #2309（https://github.com/deepseek-ai/deepseek-harness/discussions/2309）：

- 2026-08-16 有社区开发者问：第三方 CLI 命名“DeepSeek CLI”、README 使用官方鲸鱼 logo 是否允许，是否需要书面授权。
- 截至取证，只有 1 条其他社区成员评论“感觉是灰色地带”；**官方未回复**。
- 说明：没有公开的授权流程/答复先例；不能把“没人管”当作许可。

### 2.5 官方包的更新与发布事实

- 官方产品页 https://deepseek.com/harness 标注“预览版”，下载链接指向 download.deepseek.com。
- resources/app-update.yml:1-6：

    provider: generic
    url: https://download.deepseek.com/dsh-desk/feeds/win-x64/
    channel: nightly
    updaterCacheDirName: '@deepseek-aidsh-desktop-updater'
    publisherName:
      - CN=Hangzhou\20DeepSeek\20Artificial\20Intelligence\20Co.\2c\20Ltd.,O=...\2c\20Ltd.,C=CN

- 也就是说：官方桌面端当前走 **nightly** feed，更新包的发布者期望是 DeepSeek 的证书。
- map #37 已决定关闭自动更新；安装器层改名 resources/app-update.yml 即可，不改 asar。本 memo 不重复该实验，只提醒：关闭更新后，v1.5 的补丁/升级由我们负责。
- GitHub Releases 均无 assets（最新 dsh-v0.2.3-alpha.3，2026-11-28）；官方安装包只从 download.deepseek.com feed 分发。这意味着“离线拷贝”是厂内场景的现实路径，但也意味着我们拷贝的是官方分发包，不是 GitHub 源码构建产物。

### 2.6 安全声明

SAFETY.zh.md（https://github.com/deepseek-ai/deepseek-harness/blob/master/SAFETY.zh.md）：

- 第 7 行：“DeepSeek Harness 是实验性的开发者预览软件。它尚未接受安全审计，不得视为安全或可用于生产环境的软件。”
- 第 13 行：沙箱、审批提示与权限控制可降低风险，但不保证隔离，也不能保证防止损害。
- 第 27 行：本软件依照 MIT License 提供，不附带任何保证；作者和版权持有人不承担责任。

**含义：** 即使许可证允许再分发，官方也明确说这是实验性预览、未审计；厂内分发给非技术同事时，安全责任/支持责任在我们这边，MIT 的 AS IS 不能替我们承担运营责任。

## 3. 分析：MIT 覆盖什么，什么另受约束

### 3.1 MIT 覆盖的范围

MIT 文本（LICENSE:5-13）授予：

- 使用、复制、修改、合并、发布、分发、再许可、销售软件及副本的权利；
- 允许向接收者再许可（sublicense）；
- 条件：版权声明与许可声明必须包含在所有副本或实质部分中；
- 免责：AS IS，作者/版权持有人不承担担保与责任。

因此，**在著作权层面**：

- 复制/再分发 DSH 自有代码，MIT 不禁止；
- 修改 DSH 代码（包括去品牌、改 UI）也被 MIT 允许；
- 内部使用、商业使用、收费分发，MIT 都没有禁止；
- 但必须保留 MIT 通知；不能用作者名义做背书。

### 3.2 MIT 不覆盖什么

以下都不是“MIT 代码”，需要单独处理：

1. **第三方组件**
   - Electron/Chromium：安装根已有 LICENSE.electron.txt、LICENSES.chromium.html，随包保留即可，但仍有 notices 义务。
   - Node/pnpm/Python：resources/runtime 下各自 LICENSE；再分发要保留。
   - @deepseek-ai/libreoffice-kit：MPL-2.0；要提供对应源码获取方式与 NOTICE。
   - @anthropic-ai/claude-agent-sdk 与 Claude Code payload：声明“SEE LICENSE IN README.md / LICENSE.md”；官方 THIRD_PARTY_NOTICES 的授权语句是 DeepSeek 的 identity-scoped authorization，**不能假定传递给我们**。
   - 原生依赖、patches、开发依赖：以 THIRD_PARTY_NOTICES 为准；开发期依赖不分发，但打包进去的第三方必须逐项核对。

2. **品牌资产**
   - “DeepSeek”“DeepSeek Harness”、鲸鱼 logo、官方图标、产品名、About 页、 installer 图标等，属于品牌/商标范畴。
   - MIT 文本没有商标许可条款；品牌规范与用户协议 4(2) 另行限制。
   - 不能因为代码是 MIT，就认为可以用官方 logo/名称做我们发行版的门面。

3. **官方二进制/签名**
   - 官方安装器/主程序的 Authenticode 签名是 DeepSeek 的；修改后签名失效。
   - 签名不是“许可证”，但它是发布者身份与信任链；重签会把发布者变成我们。

4. **官方“本服务”的使用条款**
   - ToS 3(1) 的授权是可撤销、不可转让、非独占；4(2) 禁止未经许可使用品牌特征。
   - 开源协议的授权被 4(1) 排除在 DeepSeek 权利主张之外；但这只解决“代码著作权”，不解决商标/第三方/服务条款。

5. **安全/支持责任**
   - SAFETY 明确实验性、未审计、AS IS；我们分发给同事，运营支持/安全责任在我们，不在 MIT 作者。

### 3.3 重分发限制与品牌/商标风险

**风险 1：把“MIT”当成“整包许可”。**

- 官方安装包不是单一 MIT 作品；第三方组件、MPL-2.0、Anthropic payload 各有条款。
- 只附一份 MIT 文本，不能覆盖 LibreOffice kit 的源码义务，也不能覆盖 Claude Code payload 的“SEE LICENSE”。

**风险 2：把“官方安装包”当成“可以随便贴牌”的模板。**

- ToS 4(2) 对 DeepSeek 商标/品牌特征的使用限制很宽；品牌规范第 9 行明确说未经授权用于项目名“可能涉及商标侵权行为”。
- 重打包后如果仍叫“DeepSeek Harness 厂内版”、仍用官方图标，用户很容易以为这是 DeepSeek 官方/授权版本；这正是品牌规范第 10 行要避免的“官方背书、合作或授权”印象。

**风险 3：修改后仍保留官方签名/发布者叙事。**

- 任何重打包都会破坏官方签名；如果再用 DeepSeek 的签名叙事（“官方签名”“官方包”）就是误导。
- 用自己的证书重签后，Windows 显示发布者是我们；应用内却显示 DeepSeek Harness，这种“发布者/品牌不一致”会被用户/IT 质疑，也会放大商标风险。

**风险 4：内部再分发不是安全港。**

- “仅厂内”能降低公开混淆、降低被外部发现/追责的概率，但不改变 MIT 通知义务、第三方义务、ToS 适用性。
- 如果厂内再分发也通过内网共享/邮件，仍然是“distribution”；MIT 的通知条件仍然适用。
- 如果未来扩展到外部客户/合作方，风险等级会显著上升；#45 要求明确边界，原因就在这里。

**风险 5：Anthropic payload 的授权链不确定。**

- THIRD_PARTY_NOTICES 第 207 行的授权主语是“The project owner”（DeepSeek），限定“official ... package ... that each version declares”；它不是 Anthropic 给我们的许可，也不是可转让的授权。
- 我们再分发官方安装包时，Claude Code payload 的条款是否允许、是否需要额外许可，**不能从 MIT 或这份 notices 推导出来**；这是需要法务/供应商确认的开放项。

**风险 6：LibreOffice kit 的 MPL-2.0 源码义务。**

- 第 225/227 行明确 MPL-2.0，且“Recipients must have access to those corresponding sources and notices.”
- 再分发时必须给接收者源码获取方式（kit 仓库/对应 pin），并保留 NOTICE；只给二进制不够。

### 3.4 不确定性标注

以下问题没有公开、确定的答案，memo 不做法律结论：

- 官方安装包的再分发是否被 ToS 3(1) 允许？ToS 没有明示“再分发”条款；4(1) 的开源除外条款能否覆盖整个安装包？需要法务解释。
- 内部再分发是否构成 4(2) 的“展示、使用”？“内部”是否能降低到可接受？需要法务结合公司主体/分发范围判断。
- 品牌规范允许描述性使用，是否允许在安装器名称/About 页使用“DeepSeek Harness”做说明？第 7 行允许描述性说明，但第 9/10 行又限制项目名/宣传；边界需要具体文案审查。
- Anthropic Claude Code payload 的“SEE LICENSE”条款是否允许我们随官方安装包再分发？官方 notices 的 identity-scoped authorization 是否传递？不确定。
- 官方安装包内 MIT 文本“藏在 asar 里”是否满足“included in all copies”的字面条件？可能满足，但用户不可见；建议额外附带，避免争议。
- 若我们只分发官方安装器的 SHA256/下载链接、不复制字节，是否还算“再分发”？这是另一条路径（D 的变体），法律性质不同，需法务判断。

## 4. 选项 A-D

> 说明：A-D 不是互斥的“四选一”。**A 是技术打包方式，D 是分发边界**；推荐组合是 A+D。B/C 是另外两条路线。

### 4.1 选项表

| 选项 | 做法 | 工作量（粗估，不含法务/采购等待） | 签名/UX | 法律/品牌暴露 | 结论 |
|---|---|---|---|---|---|
| **A. 未修改官方包 + profile overlay** | 分发字节完全一致的官方安装器；wrapper/脚本校验 SHA256；静默安装；复制预置 profile；安装后改名 app-update.yml；附 MIT/第三方 notices | 1-3 人日（wrapper+overlay+测试）；若签名 wrapper，再加 1-2 周证书采购 | 官方 EV 签名保留；应用显示 DeepSeek 发布者；wrapper 可签/可不签 | 中低：再分发 + 商标展示 + 第三方义务；未修改降低“假官方”风险 | **推荐（仅厂内）** |
| **B. 带 DeepSeek 品牌重打包** | 重打安装器/加厂内标识/保留 DeepSeek 名称图标；任何改动使官方签名失效；用我们的证书重签 | 3-5 人日 + 法务审查 + 证书 | 发布者变成我们；应用仍显示 DeepSeek 品牌；SmartScreen 重新积累 | **高**：修改 + DeepSeek 品牌 + 自有签名，容易被理解为官方/授权版 | **除非书面许可+法务签核，否则不做** |
| **C. 去品牌/改名** | 从 MIT 源码重建 desktop shell/安装器；替换名称、图标、About；保留“基于 DSH”描述；自己的签名/更新 | 2-4 人周（粗估）+ 持续 fork 维护 | 发布者/品牌都是我们；无 DeepSeek 标志；需自建更新 | 中低：商标风险下降；仍有 MIT/第三方/安全/支持责任 | **v1.5 不做**；外部/长期方案另开票 |
| **D. 仅内部不公开分发** | 不公开下载；U 盘/内网共享；限定厂内同事；记录接收人；不做宣传；官方安装器 + 一页说明 | 0.5-1 人日 + 支持负担 | 取决于 A/B/C；若用 A，官方签名保留 | 中低：范围缩小，但不是安全港；ToS/第三方仍适用 | **作为 A 的分发边界，推荐** |

### 4.2 选项 A：未修改官方包 + profile overlay

**做法：**

1. 保留官方安装器字节不变；wrapper 先校验 SHA256 是否等于 013E28BC...0923。
2. 运行官方安装器（按用户安装；/S 静默参数需按 #43 实测，不要假设）。
3. 首启前/首启后复制预置 profile 到用户目录的 DSH profile（具体路径/合并语义见 docs/research/dsh-v1.5-profile-and-ui.zh.md）；只补缺失文件，不覆盖用户已有配置。
4. 安装后把 resources/app-update.yml 改名为 app-update.yml.disabled；验证应用不再检查 nightly 更新。
5. 在安装目录或开始菜单放 LICENSE-DSH.txt、THIRD_PARTY_NOTICES.md、NOTICE-INSTALLER.md。
6. wrapper 可选：若做，签名；若不做，用脚本 + README，接受“未知发布者”提示。
7. 不修改 app.asar、不替换 exe、不改官方图标/名称。

**优点：**

- 保留官方 EV 签名和 Windows 发布者身份；SmartScreen 对官方安装器的信任最好。
- 不触发“修改后重签/发布者变我们”的品牌错位。
- 工作量最小，最容易在 v1.5 时间窗内落地。
- 与 map #37 的“不改 asar”完全一致。

**风险/缺点：**

- 仍然是“再分发官方安装包”；ToS/商标/第三方问题不因“未修改”消失。
- 官方安装器显示 DeepSeek Harness；非技术同事可能以为是 DeepSeek 官方直接发的，需在 README/NOTICE 说明“由 <公司> 内部再分发，非 DeepSeek 官方支持”。
- 若 wrapper 未签名，用户先看到 SmartScreen“未知发布者”；体验差。
- 官方 nightly 更新必须可靠关闭；否则可能自动升级到新版本，破坏 profile/兼容性。
- 官方安装器可能带遥测/联网行为；需安全评审（不在本 memo 范围）。

### 4.3 选项 B：带 DeepSeek 品牌重打包

**做法（仅列出，不推荐默认做）：**

- 解包/重打 NSIS，加入厂内 profile、快捷方式、NOTICE；
- 保留“DeepSeek Harness”名称/图标，或加“厂内版”；
- 用公司证书重签安装器；
- 关闭/替换 updater；
- 可能还要改 About 页/安装器文案。

**为什么风险最高：**

- **修改 + 品牌**：用户看到 DeepSeek 品牌，但发布者是我们；这是“官方背书/授权”的强烈暗示，正撞品牌规范第 9/10 行与 ToS 4(2)。
- **签名失效**：官方 EV 签名不能保留；重签后 SmartScreen 声誉从零开始，且发布者不是 DeepSeek。
- **责任错位**：用户以为找 DeepSeek 支持，实际是我们改过的包；出问题品牌/声誉风险由我们承担。
- **第三方合规**：重打包会改变文件集合/安装流程，Anthropic/LibreOffice 等 notices 更容易漏。
- **更新链**：官方 updater 的 publisherName 是 DeepSeek；重签后更新可能失败/回退/覆盖我们的改动。

**何时才考虑：**

- 拿到 DeepSeek 的**书面商标/品牌许可**（明确允许“厂内版”使用名称/图标/签名叙事）；
- 法务对 ToS/第三方/责任出具书面意见；
- 有明确的发布者/支持主体；
- 仍然建议不要用官方 EV 签名叙事，必须明确“非官方修改版”。

### 4.4 选项 C：去品牌/改名

**做法：**

- 从 MIT 源码构建 desktop shell，或重打安装器并替换所有 DeepSeek 名称/图标/About；
- 产品名用自有品牌 + “DSH”（品牌规范第 8 行建议缩写），描述性写“基于 DeepSeek Harness 构建”；
- 保留 MIT/THIRD_PARTY_NOTICES；LibreOffice 源码链接；自己的签名/更新/支持。

**优点：**

- 商标风险最低：不再用 DeepSeek 名称/图标做产品门面。
- 可以按厂内需求改 UI/首启/更新，不受官方 asar 约束。
- 对外分发时比 A/B 更容易解释“这是我们自己的产品，基于开源 DSH”。

**缺点：**

- 与 map #37 的“不改 asar”冲突；v1.5 不做。
- 需要重建/持续维护 fork；官方升级兼容性、插件依赖、native 依赖都要自己扛。
- 仍然要满足 MIT/第三方/MPL/Anthropic 条款；不是“改名就没事”。
- 工作量远大于 A；粗估 2-4 人周起，且是持续成本。

**结论：** 作为 v2/外部发布方案另开票；v1.5 不用 C。

### 4.5 选项 D：仅内部不公开分发

**做法：**

- 不建公开下载页；不发给外部客户/合作伙伴；不宣传；
- 通过 U 盘/内网共享/软件中心分发；限定厂内同事；记录接收人/版本；
- 安装包旁放 README/NOTICE；说明“官方安装包、未修改、内部再分发、非 DeepSeek 官方支持”；
- 可选：只发 SHA256 + 官方下载链接，让用户自己从官方下载（这是更轻的再分发形式，但厂内网络可能无法访问）。

**作用：**

- 降低公开混淆/被外界发现的风险；便于出问题时收回/更新。
- 但不改变 MIT/第三方/ToS 的适用性；不是法律安全港。
- 若目标是“非技术同事一键安装”，D 单独不够，需配合 A 的 wrapper/overlay。

## 5. 代码签名方案、成本与周期

### 5.1 签名的作用与边界

- Authenticode 签名让 Windows 显示“发布者名称”，并让 SmartScreen 用发布者证书/文件哈希积累声誉。
- 签名不是“安全审计”，也不保证不报毒；它只证明“这个字节序列由该证书私钥签过”。
- 修改任何字节都会使签名失效；重签会用新证书/新发布者。

### 5.2 官方签名现状

- 官方安装器/主程序：GlobalSign GCC R45 EV CodeSigning CA 2020 签发，Signer 为杭州深度求索，2026-08-31 至 2027-09-01，DigiCert RFC3161 时间戳。
- 这意味着：**只要不分发修改后的字节，官方签名就是现成的、最好的 SmartScreen 资产**。
- 我们不能“借用”这个签名；任何重打包都要自己的证书。

### 5.3 可选签名方案

| 方案 | 成本（取证时页面价，未含税费/代理费） | 周期 | SmartScreen/UX | 适用性 |
|---|---|---|---|---|
| **保留官方签名（A）** | 0 元 | 0 天 | Windows 显示 DeepSeek；官方证书已有声誉；最佳 | 仅限字节完全一致的官方安装器 |
| **OV 企业证书（GlobalSign 中国）** | 3,488 元/年 | 3-5 个工作日签发 + Ukey 邮寄（代理商口径） | 首次仍可能“未识别”；之后按发布者/哈希积累；显示公司名 | 推荐给自建 wrapper |
| **EV 企业证书（GlobalSign 中国）** | 5,880 元/年 | 5-7 个工作日签发 + Ukey 邮寄 | **与 OV 相同**；EV 不再绕过 SmartScreen | 仅为满足企业采购/形象，不解决告警 |
| **Azure Artifact Signing（原 Trusted Signing）** | 9.99 美元/月起 | 身份验证数个工作日 | 无硬件 token；声誉随时间/下载量积累 | 中国大陆主体不能申请 Public Trust；不适用 |
| **自签 + GPO/Intune 白名单** | 0 元证书 + IT 工时 | 1-3 天部署 | 与未签名相同；SmartScreen 仍告警；仅受管设备信任 | 仅限域内/Intune 管理设备，不适合非技术同事 |
| **不签名** | 0 元 | 0 天 | “Windows protected your PC”；用户须点“仍要运行”；企业策略可能完全阻止 | 不推荐 |

### 5.4 价格/周期证据

- GlobalSign 中国：https://www.globalsign.cn/shop/code-signing
  - 标准代码签名（OV）3,488 元/年；EV 代码签名 5,880 元/年。
  - 页面注明：根据 CA/B 论坛有效期调整，不再签发 2/3 年期，目前仅 1 年期（366 天）；最长 460 天仅适用于续订结转。
  - USB Token 已含在证书价格内；可选 HSM/Azure Key Vault；仅可签发给合法注册的组织。
  - 页面未承诺具体签发天数；联系 021-60952260 / marketing.cn@globalsign.com。
- 签发流程（DigiCert 代理商文档，非 GlobalSign SLA）：https://docs.volcengine.com/docs/certificate-center/code-signing-certificate-moderation-and-issuance-process
  - OV：组织验证 → 签发 → 导入 Ukey → 邮寄；“一般需要 3-5 个工作日签发”。
  - EV：可能还要公章申请表、基本存款账户信息、联系人身份证、律师函等；“一般需要 5-7 个工作日签发”；邮寄另计。
- CA/B Forum CSBR v3.11：https://github.com/cabforum/code-signing/blob/main/docs/CSBR.md
  - 6.2.7.4.2：自 2023-06-01 起，代码签名证书私钥必须在 FIPS 140-2 Level 2 或 CC EAL4+ 硬件模块中生成/存储/使用（USB token/HSM/TPM）。
  - 6.3.2：2026-03-01 起签发有效期最长 460 天；此前最长 39 个月。
  - 云签名服务私钥须 FIPS 140-2 level 3 或 EAL4+。
- Azure Artifact Signing：https://learn.microsoft.com/en-us/azure/trusted-signing/quickstart
  - Public Trust 组织地区：United States, Canada, European Union, United Kingdom, Australia, New Zealand, Japan, South Korea, Singapore, Switzerland, Norway, Israel；个人仅 US/Canada。
  - 原文：“These geographic restrictions do not apply to Private Trust certificates.”
  - 中国大陆主体不在 Public Trust 列表；Private Trust 只能在受管信任链内使用，不能获得公共 SmartScreen 声誉。
  - 价格：9.99 美元/月起（Microsoft 页面）。

### 5.5 SmartScreen 的现实

Microsoft 官方页：https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation

- 签名证书（OV/EV）首次下载仍可能被标为“未识别”，直到发布者/文件哈希积累声誉；显示“已验证发布者”。
- 未签名：显示“Windows protected your PC”，用户必须点“Run anyway”；企业策略可以完全阻止。
- 自签：与未签名相同（除非终端已信任根证书）。
- 原文：“Note EV certificates no longer bypass SmartScreen. ... EV certificates may matter for enterprise procurement, but they no longer impact SmartScreen behavior. Paying a premium for EV solely to avoid SmartScreen warnings is no longer justified.”
- 声誉积累“can take several weeks and hundreds of clean installs from a wide audience”；没有手动提交审核的快速通道。
- 对厂内 20-100 台机器，**不要指望新证书很快消除告警**；要么接受首次提示，要么用官方签名（A），要么 IT 统一推送信任/白名单。

**结论：**

- 如果走 A 且不修改官方字节：**不需要新证书**，官方 EV 签名就是最优解。
- 如果需要 wrapper：OV 足够；EV 的溢价不解决 SmartScreen，只对某些企业采购/形象有帮助。
- 自签+白名单只适合“域内/Intune 已管理”的终端；对非技术同事的首次安装体验最差。
- 完全不签名不可取；除非分发方式能避免 MOTW（例如内网/U 盘且无 Mark-of-the-Web），但这只是绕过提示，不是合规方案。

## 6. 推荐路径

### 6.1 推荐：A + D（仅厂内）

**一句话：** 分发**字节完全一致的官方安装器**，用**可选签名的 wrapper**做 profile overlay/关闭更新/放 notices；**仅厂内、不公开**；在法务确认前不做 B，v1.5 不做 C。

具体步骤：

1. **法务预审（G1）**：把本 memo + 官方 ToS/品牌/THIRD_PARTY_NOTICES 交公司法务；重点问三件事：
   - 内部再分发未修改官方安装包是否可接受（ToS 3(1)/4(2)）；
   - 安装器/文档中的描述性使用文案是否可接受；
   - Anthropic payload/LibreOffice MPL 的再分发义务如何满足。
2. **包装（A）**：
   - wrapper 校验官方安装器 SHA256；
   - 运行官方安装器（/S 需实测）；
   - 复制预置 profile（只补缺失，不覆盖用户配置）；
   - 改名 app-update.yml，验证更新关闭；
   - 放 LICENSE-DSH.txt、THIRD_PARTY_NOTICES.md、NOTICE-INSTALLER.md；
   - 不碰 app.asar/exe/图标。
3. **签名（可选）**：
   - 若 wrapper 需要签名，采购 OV（3,488 元/年），不用 EV；
   - 若暂不采购，接受 wrapper 的 SmartScreen 提示，并在 README 写清“更多信息→仍要运行”；
   - 官方安装器本身仍有 DeepSeek EV 签名。
4. **分发（D）**：
   - 仅厂内；U 盘/内网共享；记录接收人/版本；不建公开下载页；不对外宣传；
   - README 明确“非 DeepSeek 官方发布/支持；DeepSeek Harness 是 DeepSeek 注册商标；基于 MIT 发布”。
5. **支持**：
   - 指定内部支持人；记录官方版本 0.2.2-rc.5；关闭 nightly 后由我们按需升级；
   - 出问题可回滚到官方安装器/上一版 profile。

### 6.2 不推荐/暂缓

- **B（带 DeepSeek 品牌重打包）**：除非拿到 DeepSeek 书面许可 + 法务签核；否则不做。
- **C（去品牌/改名）**：与 map #37“不改 asar”冲突；v1.5 不做；若 A 被法务否决，另开票做 C。
- **纯 D 不带 A**：只发官方安装器 + README，非技术同事的 profile/更新/首启体验不完整；可作为 A 的降级版。
- **不签名 + 公开分发**：最差组合；不要做。

### 6.3 决策门槛

| 门槛 | 需要谁 | 通过标准 |
|---|---|---|
| G1 法务 | 公司法务/外部律师 | 对 A 的内部再分发出书面可接受意见；对文案/第三方义务有明确要求 |
| G2 品牌 | 公司市场/法务 | 安装器名称、About 文案、图标不使用官方 logo/完整商标；描述性用语符合品牌指南 |
| G3 预算 | 财务/IT | 若签名 wrapper，OV 3,488 元/年 + 采购周期获批 |
| G4 终端 | IT | 确认 Windows 10/11、普通用户权限、可关闭更新、可接受首次 SmartScreen 提示 |
| G5 支持 | 业务/IT | 指定支持人、升级节奏、回滚方案 |
| G6 外部边界 | 业务负责人 | 明确仅厂内；外部发布需重新开 #45/法务评审 |

## 7. 应用名、图标、关于页、发布者：建议

| 项 | A（推荐，未修改官方包） | B（不推荐默认做） | C（v1.5 不做） |
|---|---|---|---|
| **应用名** | 应用内保持官方 **DeepSeek Harness**；wrapper/安装器名用 **<公司> DSH 安装器**（DSH 为品牌指南建议缩写） | “DeepSeek Harness 厂内版”之类；**直接使用完整商标做项目名，风险高** | 自有产品名 + “DSH”；描述性写“基于 DeepSeek Harness 构建” |
| **图标** | 应用内官方图标；wrapper 用公司自有图标，**不要用官方鲸鱼/官方 icon 做 wrapper 门面** | 保留官方图标；风险最高（暗示官方） | 全部自有图标；不出现官方 logo |
| **关于页** | 官方 About 不改；另放 NOTICE-INSTALLER.md，写 MIT 归属、第三方 notices、非官方声明 | 可在 About 加“由 <公司> 修改”，但不能暗示 DeepSeek 背书 | 自有 About：版权、MIT 全文、第三方 notices、源码链接、非官方声明 |
| **发布者** | 官方二进制显示 Hangzhou DeepSeek；wrapper 若签名显示 <公司> | 显示 <公司>，但应用仍 DeepSeek 品牌；错位最明显 | 显示 <公司> |
| **签名** | 官方 EV 保留；wrapper 可选 OV | 必须重签（OV/EV）；官方签名失效 | 必须重签（OV/EV） |
| **更新** | 安装后关闭 app-update.yml；手动升级 | 必须替换/关闭官方 updater | 自建更新 |
| **支持** | <公司> 内部支持；MIT AS IS；SAFETY 预览 | 同上，但用户可能误找 DeepSeek | 同上，品牌边界清楚 |

### 7.1 推荐文案（可直接给法务/市场审）

安装器 README / NOTICE-INSTALLER.md：

    本安装器由 <公司> 制作，用于厂内同事安装 DSH 工作环境。
    它包含一份未修改的官方 DeepSeek Harness 0.2.2-rc.5 Windows 安装包。
    DeepSeek Harness 由杭州深度求索人工智能有限公司开发，依 MIT License 发布。
    DeepSeek Harness 是 DeepSeek 的注册商标；本安装器不是 DeepSeek 官方发布，
    也未获得 DeepSeek 的背书、合作或授权。
    第三方组件许可见 THIRD_PARTY_NOTICES.md；DSH 的 MIT 许可见 LICENSE-DSH.txt。
    本软件按“AS IS”提供，不附带任何担保；官方 SAFETY 声明称其为实验性开发者预览，
    尚未接受安全审计，不得视为安全或可用于生产环境的软件。

About/帮助页可加一句：

    基于 DeepSeek Harness 构建（MIT）。DeepSeek Harness 是 DeepSeek 的注册商标。
    本产品由 <公司> 维护，非 DeepSeek 官方产品。

**注意：** 这段文案是“描述性使用”，符合品牌指南第 7 行；但最终是否可接受仍应由法务/市场确认。

### 7.2 发布者名称

- 官方二进制：发布者是 Hangzhou DeepSeek；这是事实，不需要我们改。
- wrapper：发布者应是**实际签约主体**（公司全称），不要用“DeepSeek”“DSH 官方”之类；证书 CN/O 决定 Windows 显示。
- 若 wrapper 未签名：显示“未知发布者”；README 要解释，但不要伪造发布者。
- 若未来 C：发布者是公司；产品名/图标/About 全部自有，描述性提及 DSH 即可。

## 8. 用户必须回答的开放问题

> 这些是 grilling 的问题清单；没有答案就不应把 #45 标成已决策。

| # | 问题 | 为什么必须回答 | 默认假设（若用户不答） |
|---|---|---|---|
| 1 | **风险承受度**：只接受官方下载（零再分发）？接受 A 的内部再分发？接受 B 的修改+品牌（需许可）？ | 决定 A/B/C/D 的取舍；不同选择的法律/品牌暴露差一个量级 | 只接受 A+D，不做 B/C |
| 2 | **内部/外部边界**：仅本公司员工？含子公司/外包/客户？是否公开下载？ | ToS/商标/第三方风险随范围放大；#45 明确要求边界 | 仅本公司厂内员工，不公开 |
| 3 | **品牌授权**：公司与 DeepSeek 有没有现有合作/授权？愿不愿意发书面许可请求？谁去谈？ | B 的前提；A 的文案也可能需要确认 | 没有现有授权；先发书面请求，未获回复前不做 B |
| 4 | **发布者主体**：哪个法律实体签约/签名？能否通过 CA 组织验证（营业执照、电话、银行/对公信息）？ | 决定证书申请与 Windows 发布者名称 | 用公司主体；若无法验证，则不签名 |
| 5 | **预算**：OV 3,488 元/年、EV 5,880 元/年、还是 0 元（不签名/自签）？谁承担续费？ | 决定 wrapper 的 UX 与 SmartScreen 策略 | 先不买证书；接受 wrapper 首次提示；若业务要求无提示再采购 OV |
| 6 | **终端管理**：机器是否域加入/Intune？能否推送根证书/应用白名单？Windows 10/11 比例？ | 自签+白名单只在受管设备可行；否则必须 OV/官方签名 | 未管理；不依赖自签白名单 |
| 7 | **分发方式**：U 盘/内网共享/软件中心/公开链接？是否会有 MOTW？ | 影响 SmartScreen 提示与“再分发”性质 | U 盘/内网共享，仅厂内 |
| 8 | **更新/支持**：接受冻结 0.2.2-rc.5 多久？谁负责升级/回滚/支持？ | 关闭 nightly 后我们承担补丁/兼容责任 | 冻结到 v1.5 结束；IT 指定支持人 |
| 9 | **应用身份**：必须显示“DeepSeek Harness”，还是可以显示“<公司> DSH”？图标能否用官方？ | 决定 A（不能改）还是 C（要重建）；B 的风险 | 应用内保留官方名；wrapper 用自有名/图标 |
| 10 | **法务审查**：是否愿意让法务对 ToS/品牌/第三方出书面意见？时间窗？ | 这是唯一能把“不确定”变成“可决策”的步骤 | 必须先审；未审不公开分发 |

## 9. 证据与引用

### 9.1 本机取证

| 对象 | 路径/值 | 关键事实 |
|---|---|---|
| 官方安装器 | C:/Users/s0364/Downloads/deepseek-harness-0.2.2-rc.5-win-x64.exe | 299,593,552 B；SHA256 013E28BC...0923；Authenticode Valid；DeepSeek EV 签名 |
| 已安装主程序 | C:/Users/s0364/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe | 246,341,104 B；SHA256 96062A66...029A；同样 Valid |
| 更新配置 | .../resources/app-update.yml:1-6 | generic feed；channel nightly；publisherName 为 DeepSeek |
| 桌面包元数据 | .../resources/app.asar!/package.json:6,19,20,21-27 | license MIT；appId com.deepseek.dsh；nightly；update origin harness.deepseek.com |
| DSH MIT 文本 | .../resources/app.asar!/dsh/node_modules/@deepseek-ai/dsh/LICENSE:1-21 | MIT；Copyright 2026 DeepSeek；通知保留条件 |
| 安装根许可 | .../LICENSE.electron.txt、LICENSES.chromium.html、7zip-* | 只有 Electron/Chromium/7zip；无 DSH LICENSE/THIRD_PARTY_NOTICES |
| 打包资源 | .../resources/icon.png、tray.ico | 官方品牌资产；未单独给出 MIT/商标许可 |
| 签名证书 | Signer/Issuer/Serial/Thumbprint 见 §2.1 | GlobalSign GCC R45 EV CodeSigning CA 2020；2026-08-31 至 2027-09-01 |

### 9.2 一手 URL

- 官方仓库：https://github.com/deepseek-ai/deepseek-harness
- LICENSE：https://github.com/deepseek-ai/deepseek-harness/blob/master/LICENSE
- THIRD_PARTY_NOTICES：https://github.com/deepseek-ai/deepseek-harness/blob/master/THIRD_PARTY_NOTICES.md
- 品牌规范（中）：https://github.com/deepseek-ai/deepseek-harness/blob/master/BRAND_GUIDELINES.zh.md
- 品牌规范（英）：https://github.com/deepseek-ai/deepseek-harness/blob/master/BRAND_GUIDELINES.md
- SAFETY（中）：https://github.com/deepseek-ai/deepseek-harness/blob/master/SAFETY.zh.md
- 官方产品页：https://deepseek.com/harness
- Harness 用户协议（中）：https://www.deepseek.com/harness/terms-of-use/
- Harness 用户协议（英）：https://www.deepseek.com/en/harness/terms-of-use/
- 通用 DeepSeek 用户协议：https://cdn.deepseek.com/policies/zh-CN/deepseek-terms-of-use.html
- 官方签名 runbook：https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/desktop/windows-signing
- Discussion #2309：https://github.com/deepseek-ai/deepseek-harness/discussions/2309
- Microsoft 代码签名选项：https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options
- Microsoft SmartScreen 声誉：https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation
- Azure Artifact Signing quickstart：https://learn.microsoft.com/en-us/azure/trusted-signing/quickstart
- CA/B Forum CSBR v3.11：https://github.com/cabforum/code-signing/blob/main/docs/CSBR.md
- GlobalSign 中国代码签名：https://www.globalsign.cn/shop/code-signing
- DigiCert 代理商签发流程：https://docs.volcengine.com/docs/certificate-center/code-signing-certificate-moderation-and-issuance-process
- 官方 Releases：https://github.com/deepseek-ai/deepseek-harness/releases

### 9.3 关键原文（节选）

**MIT（LICENSE:5-13、15-21）**

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

**ToS 4(2)（商标限制）**

    未经我们许可，请不要擅自使用本产品相关的包括但不限于“深度求索”、“DeepSeek”、“DeepSeek Harness“等在内的任何商标、服务标记、商号、域名、网站名称、公司徽标 (LOGO)、URL或其他显著品牌特征等，不得将本条款前述标识以单独或结合任何方式展示、使用或申请注册商标、进行域名注册等，也不得实施向他人明示或暗示有权展示、使用、或其他有权处理该些标识的行为。

**品牌规范第 9 行**

    在项目命名时，请避免直接使用完整的“DeepSeek Harness”商标。“DeepSeek Harness”是深度求索公司的注册商标，未经授权用于项目名，容易引发用户的误解和混淆……同时，也可能涉及商标侵权行为。

**THIRD_PARTY_NOTICES 第 6 行**

    DeepSeek Harness is licensed under [MIT](LICENSE). It depends on the third-party software listed below. Each project remains under its own license; nothing in this file changes those terms.

**THIRD_PARTY_NOTICES 第 207 行**

    The project owner authorizes distribution of every version of the official @anthropic-ai/claude-agent-sdk package and the official Claude Code CLI/platform payloads that each version declares through optionalDependencies. This identity-scoped authorization does not classify their declared terms as permissive and does not cover any unrelated runtime package; version, declared-license, and payload-set changes still require the ordinary dependency, lockfile, compatibility, terms, and notices review.

**THIRD_PARTY_NOTICES 第 227 行**

    Recipients must have access to those corresponding sources and notices.

**SAFETY 第 7 行**

    DeepSeek Harness 是实验性的开发者预览软件。它尚未接受安全审计，不得视为安全或可用于生产环境的软件。

**SmartScreen**

    Note EV certificates no longer bypass SmartScreen. Years ago, signing files with an Extended Validation (EV) code signing certificate would result in positive SmartScreen reputation by default, but this behavior no longer exists. EV certificates may matter for enterprise procurement, but they no longer impact SmartScreen behavior. Paying a premium for EV solely to avoid SmartScreen warnings is no longer justified.

**Azure 地区限制**

    These geographic restrictions do not apply to Private Trust certificates.

### 9.4 取证命令（可复现）

    Get-FileHash -LiteralPath "C:/Users/s0364/Downloads/deepseek-harness-0.2.2-rc.5-win-x64.exe" -Algorithm SHA256
    Get-AuthenticodeSignature -LiteralPath "C:/Users/s0364/Downloads/deepseek-harness-0.2.2-rc.5-win-x64.exe" | Format-List *
    Get-AuthenticodeSignature -LiteralPath "C:/Users/s0364/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe" | Format-List *
    Get-Item -LiteralPath "C:/Users/s0364/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe" | Select-Object -ExpandProperty VersionInfo

asar 读取：使用 Node/Python 解析 asar header（offset 0 uint32=4；offset 4 header_size；offset 8 object_size；offset 12 json_size；offset 16 JSON），再按条目读取；本 memo 的 asar 行号来自 read 工具对 asar 内路径的直接读取。

### 9.5 限制

- 未运行官方安装器，未验证 /S 静默安装参数；/S 行为需 #43 实测。
- 未打开官方安装器的 EULA 页面；安装器是否展示/要求接受 ToS 未验证。
- 未联系 DeepSeek 法务/商务；未取得书面许可。
- 未对 Anthropic Claude Code payload 的 LICENSE 做全文核对；只看到 THIRD_PARTY_NOTICES 的“SEE LICENSE”与 identity-scoped authorization。
- 未做法律检索（中国商标法/反不正当竞争/消费者权益等）；本 memo 只基于官方文本与工程事实。
- 价格/地区资格是取证时页面信息，可能变化；下单前需向 CA/代理商确认。

## 10. 给 #45 的一页决策记录模板

    ## 决策
    - 选项：A+D（未修改官方安装包 + profile overlay；仅厂内）
    - 不选：B（无书面品牌许可，不做）；C（与“不改 asar”冲突，v1.5 不做）

    ## 应用身份
    - 应用内名称：DeepSeek Harness（官方，未修改）
    - 安装器/包装名：<公司> DSH 安装器
    - 图标：应用内官方；安装器自有，不使用官方鲸鱼/logo
    - 关于页/README：官方 About + NOTICE-INSTALLER.md（MIT 归属、第三方 notices、非官方声明）
    - 发布者：官方二进制 Hangzhou DeepSeek；安装器 <公司>（若签名）

    ## 签名
    - 官方安装器：保留 DeepSeek EV 签名（字节不变）
    - 安装器 wrapper：OV 证书（3,488 元/年）或暂不签名（接受首次 SmartScreen 提示）
    - 不买 EV（不解决 SmartScreen）

    ## 边界
    - 仅本公司厂内员工；不公开下载；不外发客户/合作伙伴
    - 记录接收人/版本；U 盘/内网共享；不做宣传

    ## 前提条件
    - 法务对 A 的内部再分发出书面可接受意见
    - 品牌/市场确认安装器文案与图标
    - 若签名 wrapper：OV 证书采购完成
    - IT 确认终端安装/关闭更新/支持流程

    ## 开放问题
    - 风险承受度：是否接受“再分发未修改官方包”的剩余不确定性？
    - 是否愿意向 DeepSeek 发书面许可请求？谁负责？
    - 发布者主体/CA 验证材料是否齐全？
    - 是否接受 wrapper 首次 SmartScreen 提示，还是必须买 OV？
    - 冻结 0.2.2-rc.5 的期限与升级/支持负责人？

---

**最终提醒：** 本 memo 是决策输入，不是法律意见。A+D 是“工程上最可行、品牌上最克制”的路径，但它**不能消除**再分发/商标/第三方条款的不确定性；B 需要书面许可，C 需要重建，D 只是边界。请让法务在 G1 给出书面意见后再对外分发。
