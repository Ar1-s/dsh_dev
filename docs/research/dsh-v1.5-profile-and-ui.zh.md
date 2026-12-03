# DSH v1.5 发行方案：预置 profile、UI 精简与安装/更新事实核查

> 日期：2026-12-02
> 对象：本机安装的 DeepSeek Harness **0.2.2-rc.5**（Electron，构建 commit `3f85d88`）
> 性质：源码取证 + 临时 `DSH_HOME` 等价实验；不修改真实 `C:\Users\s0364\.dsh`，不重启当前 GUI，不运行安装器。
> 证据约定：`app.asar!lib/main.js:行号` 指安装目录 `resources\app.asar` 内条目；`app.asar!dsh/node_modules/...` 指包内条目。压缩单行文件用“偏移”代替行号。

## 0. 结论速览

| 问题 | 结论 | 关键证据 |
|---|---|---|
| 1. 首启前预置 `profiles\desktop` 会不会被重建/覆盖 | **会原样使用，不会按官方 bundles 重建**；仅缺失文件才补齐，已有文件不动。第三方 bundle 只要 `node_modules` 和兼容性满足，会进入组合树。 | `app.asar!lib/main.js:11311-11326`；等价实验 `init-probe-preset.json:27` |
| 2. 能否只用 profile 级 `cordis.patch.yml` 去掉两个 UI 入口 | **可行，不需要改 asar**。patch 按 `id` 覆盖 bundle 行；client 侧跳过 `disabled` entry，两个包的 sidebar/panel 注册代码不执行。 | `app.asar!dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js:506-556`、`dsh-client-modules/lib/index.js:908-914`；A/B 73 vs 75 |
| 3. 不登录能否进入“添加 API Key” | **能**。welcome 默认是 `entry` 二选一页，`Add API Key` 按钮直接切到 key 表单，不先调登录；“Set up later”会直接进工作区。 | `app.asar!lib/welcome/welcome.js` 偏移 224441 起；`lib/main.js:16011-16012`、`:21572` |
| 4. 升级替换什么、profile 是否保留、有无版本迁移 | 升级是 **electron-updater 下载完整 NSIS 安装器并执行覆盖安装**，不是逐文件补丁；精确文件表未取得。profile 在 `~/.dsh/profiles/desktop`，在安装目录外，升级流程没有删除它的代码；当前版本没有版本号驱动的 profile 迁移/重置。 | `electron-updater/out/NsisUpdater.js:101-131`；`lib/main.js:14723-14904`、`:11463-11467` |
| 5. 安装器形态 | **NSIS 3.04、per-user、`$LOCALAPPDATA\Programs`、HKCU 卸载项，支持 `/S`**；形态与 electron-builder NSIS 目标一致。未实际运行安装器。 | `installer-evidence.txt:67-75`、`:106-108` |

## 1. 实验边界与方法

- 临时 home：`D:\dsh_dev\.cache\v15-probe\home1`。真实 `C:\Users\s0364\.dsh` 下的 profile 未读写。
- 当前 GUI `http://127.0.0.1:50807` 未停止、未重启。
- 之所以用 `test` / `preset` profile 做等价实验：`dsh --profile desktop` 被明确拒绝，报 `profile "desktop" is managed exclusively by the Electron application`；桌面 profile 不能由 CLI 启动。因此 CLI 实验复用的是同一套 `dsh-app-boot` 组合器与 `initProfile`。
- 浏览器 DOM 验证未完成：Edge/Chrome headless 在当前 DSH 沙箱内被拒绝（`Start-Process` 报 `Access is denied`；直接运行报 crashpad `OpenProcess 0x5`，随后 `FATAL:mojo\public\cpp\platform\platform_channel.cc:112 Check failed: 拒绝访问 (0x5)`）。运行时证据改用 HTTP 拉页面 + 解析内联 `__DSH_BOOT__` 图。
- 安装器未运行；安装器文件表未解包。

## 2. 预置 profile：原样使用，还是重建/覆盖？

### 2.1 启动链：每次启动都会跑 `applyRelease`，但它不“重建”

桌面 app 每次启动 backend 前都会执行：

```text
reconcileBackend()
  -> await Promise.all([ manager.applyRelease(), prepareHostEnvironment() ])
```

证据：`app.asar!lib/main.js:20674-20679`。

`applyRelease` 在 profile 锁内依次做四件事（`app.asar!lib/main.js:11492-11498`）：

1. `readDesktopRuntime(runtime.dsh)`
2. `migrateProfileSettings(profile)`
3. `createPluginProfile(profile)`
4. `removeLinkProjections(profile)`

锁文件是 `profiles\desktop\lock`（pid 文本，`openSync` 的 `wx` 模式），见 `lib/main.js:11500-11534`。

其中 `createPluginProfile` 只调用：

```text
initProfile(projectDir, WEB_PROFILE.bundles)
```

见 `lib/main.js:11537-11539`；`WEB_PROFILE = PROFILE_TEMPLATES.web` 在 `lib/main.js:11453`，而 `PROFILE_TEMPLATES.web = [@deepseek-ai/dsh-base, @deepseek-ai/dsh-web-app]` 在 `lib/main.js:10884-10890`。

### 2.2 `initProfile` 的 no-overwrite 语义

`app.asar!lib/main.js:11311-11326` 的逻辑：

- `mkdir(profileDir, { recursive: true })`；
- `package.json`：**仅当不存在**时写入；如果已存在，一个字节都不改；
- `cordis.patch.yml`：**仅当缺失**时写入默认的注释 + `[]`；
- `pnpm-workspace.yaml`：**仅当缺失**时写入 workspace 模板；
- 源码注释明确写着：`Existing files are never touched, so re-running is a no-op on an initialized profile`（`lib/main.js:11305-11307`）。
- `PROFILE_PATCH_TEMPLATE` 定义在 `lib/main.js:11293`，只在 `:11324` 的“patch 文件缺失”分支使用；它不是每次启动都写。
- 在 `lib/main.js` 中搜索 `ensureProfile` **无命中**；桌面侧的初始化入口就是 `createPluginProfile`（`:11537`）→ `initProfile`（`:11311`），没有第二个 ensure/repair 函数。

同样的 no-overwrite 语义也在 `@deepseek-ai/dsh-app-boot` 的 `initProfile` 中（`app.asar!dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js:1391-1407`）。

### 2.3 已有 `package.json` 时的加载路径

CLI / app-boot 侧 `loadProfile` 只在 `package.json` **不存在**时按模板初始化；存在则直接走：

```text
removeLinkProjections(profile)
  -> normalizeShippedProfile(name, dir, manifest)
  -> loadProfileDirectory(dir)
```

证据：`dsh-app-boot/lib/index.js:1851-1860`。

关键点：

- `normalizeShippedProfile` 只对 `INSTALLATION_OWNED_PROFILE_TUPLES` 里的 profile 名、且 bundles 与该 tuple **完全相等**时才改写（`dsh-app-boot/lib/index.js:1730-1739`）；其他列表不动（`:1750-1751`）。
- 该 tuple 表只有 headless 旧三元组（`dsh-official-bundles/lib/index.js:15-19`）；`desktop` 不在 `PROFILE_TEMPLATES` 中（模板只有 acp/web/headless/sdk/sdk-minimal，见 `dsh-official-bundles/lib/index.js:4-10`）。
- `dropRetiredBundles` 只过滤两个已退役的 experimental bundle（`dsh-official-bundles/lib/index.js:21`），不会动第三方 bundle。

因此，**预置的 bundle 列表不会被官方模板回写**。

### 2.4 第三方 bundle 的解析

`dsh-app-boot/lib/index.js:1779-1784` 的 `resolveBundleDir` 先找安装锚点，再找 profile 的 `package.json`；解析不到会抛：

```text
cannot resolve profile bundle ... run dsh plugin --profile ... install
```

`loadProfileDirectory` 对每个 bundle 做 `try`：读 manifest、检查 `dsh.bundle`、平台兼容性、插件兼容性、patch 路径；任何错误都进入 `skippedBundles`，**不写 manifest，也不中止整个启动**（`dsh-app-boot/lib/index.js:1800-1826`）。

这意味着：

- 预置的第三方 bundle 只要 `node_modules` 已就位、`dsh.bundle` 声明正确、兼容性通过，就会正常进入组合树；
- 如果只写了 `package.json` 的 `dsh.profile.bundles` 而没把 `node_modules` 放好，桌面 app **不会自动 `pnpm install`**，该 bundle 会被静默跳过；
- 如果 `package.json` 本身损坏/JSON 解析失败，`loadProfileDirectory` 会抛错，属于启动失败，不是“回退到默认 profile”。

### 2.5 等价实验与结果

实验 profile：`D:\dsh_dev\.cache\v15-probe\home1\profiles\preset`

- `package.json` 的 `dsh.profile.bundles` 为：
  `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`@local/dsh-plugin-admin`；
- `dependencies` 含 `@local/dsh-plugin-admin: file:../../../../../plugins/dsh-plugin-admin`；
- `node_modules/@local/dsh-plugin-admin` 已就位；
- `cordis.patch.yml` 含 `- id: ui-plugin-manager, disabled: true`。

命令：

```powershell
$env:DSH_HOME='D:\dsh_dev\.cache\v15-probe\home1'
dsh --profile preset --dump-config
```

输出保存为 `D:\dsh_dev\.cache\v15-probe\config-preset.yml`：

- `:1291-1293` 出现 `# == @local/dsh-plugin-admin` 和 `- id: plugin-admin` / `name: '@local/dsh-plugin-admin'`，证明第三方 bundle 进入组合；
- `:584-587` 显示 `ui-plugin-manager` 仍为官方 `name`，但 `disabled: true` 已被 profile patch 覆盖。

随后直接 import `app.asar` 内的 `@deepseek-ai/dsh-app-boot/lib/index.js`，对同一个 `preset` 目录调用：

```js
initProfile(dir, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
```

结果保存在 `D:\dsh_dev\.cache\v15-probe\init-probe-preset.json`：

- `:27` `unchanged: true`；
- `:2` `initProfileType: "function"`；
- `:4-5` 与 `:16-17` 的 `package.json` / `cordis.patch.yml` SHA-256 完全相同：
  - package.json：`1f6a72bccfa9e94a856e78bd802c8576a1b0c56e96b55bf2746ff118d85f6b35`
  - cordis.patch.yml：`7740c488deb7d3bd4f06b3bb89bf01a003ffa6e3b303dc7ee3e292addf0f1967`
- `:29` `EXIT=0`。

**结论：** 如果安装器在首启前把 `profiles\desktop` 的 `package.json`、`cordis.patch.yml`、`node_modules` 都写好，桌面 app 会原样使用这份 profile；`applyRelease` 每次启动仍会执行，但 `initProfile` 只补缺失文件，不会把 bundles 改回 `dsh-base + dsh-web-app`。风险不在“覆盖”，而在“文件损坏导致启动失败”或“第三方包缺失被静默跳过”。

### 2.6 会改动 profile 的例外

不是正常启动路径，但发行方案要写清楚：

- **致命错误恢复**：`DesktopFatalRecovery` 在崩溃恢复时调用 `DesktopProjectManager.disableAllPlugins()`（`lib/main.js:20083-20088`），后者在锁内调用 `sanitizeProfile('dsh', profile, WEB_PROFILE.bundles)`（`lib/main.js:11486-11488`）。`sanitizeProfile` 会把 `cordis.patch.yml` 改名为 `.bak-<timestamp>`，再按官方 bundles 写回（`lib/main.js:11432-11447`）。这是恢复路径，不是每次启动。
- **legacy workspace 迁移**：`migrateProfileSettings` 只把一段固定 legacy `pnpm-workspace.yaml` 文本重写为 `workspaceFile()`（`lib/main.js:11463-11467`），没有版本判断，也不会碰 bundles。
- **link projection 清理**：`removeLinkProjections` 只删除 `node_modules` 中指向 `profile/.dsh-module-fallback/node_modules` 的旧 link 投影，然后删该目录（`lib/main.js:11337-11346`）；pnpm 安装的包与其他 symlink 不动。

## 3. UI 精简：只靠 profile 级 patch 是否可行？

### 3.1 patch 合并顺序

`app.asar!dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js:1913-1922` 的 `readProfilePatches` 顺序：

1. 各 bundle 的 `cordis.patch.yml`（按 `dsh.profile.bundles` 顺序）；
2. profile 自己的 `cordis.patch.yml`；
3. `$DSH_HOME/cordis.patch.yml`；
4. launcher 的 `--patch` overlays；
5. telemetry 补丁。

合并由 `applyPatches` 完成（`dsh-app-boot/lib/index.js:506-556`）：

- 以空数组为根；
- 每条 patch 按 `id` 找 entry；
- 带 `insert` 的插入到指定 group；
- 不带 `insert` 的，把除 `id` / `insert` / `name` 外的字段覆盖到目标 entry（所以 `disabled: true` 直接生效）；
- `name` 不匹配时只 warn 跳过，不会误改同名不同包的行。

web-app 的 bundle patch 中：

- `ui-plugin-manager`：`D:\dsh_dev\.cache\dsh-t5\web-app\package\cordis.patch.yml:338-342`，name 为 `@deepseek-ai/dsh-client-ui-plugin-manager`；
- `ui-schedule`：同文件 `:431-434`，name 为 `@deepseek-ai/dsh-client-ui-schedule`；
- `ui-sidebar`：同文件 `:283-288`。

### 3.2 `--dump-config` 验证

测试 profile `D:\dsh_dev\.cache\v15-probe\home1\profiles\test\cordis.patch.yml` 只写两条：

```yaml
- id: ui-plugin-manager
  disabled: true
- id: ui-schedule
  disabled: true
```

执行：

```powershell
$env:DSH_HOME='D:\dsh_dev\.cache\v15-probe\home1'
dsh --profile test --dump-config
```

输出 `config-test.yml`：

- `:584` 注释标明该行被 `profiles\test\cordis.patch.yml` patch；
- `:585-587` `ui-plugin-manager` 仍是官方 `name`，但 `disabled: true`；
- `:635-638` `ui-schedule` 仍是官方 `name`，但 `disabled: true`。

这说明 **profile 层 patch 确实按 id 覆盖了 bundle 层**，不需要改 asar 里的 web-app patch。

### 3.3 client 端如何消费 `disabled`

`app.asar!dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js`：

- `:129-145` 文档说明：node half 扫描 host Loader 的 entries，把声明了 `dsh.client` 的包组合成 `window.__DSH_BOOT__`；
- `:557-561` `bootInjections` 把该 graph 作为 `__DSH_BOOT__` 注入首页；
- `:908-914` 的 `processOne` 中：
  ```js
  if (entry.fiber === void 0 || entry.disabled) continue;
  ```
  即 `disabled` 的 entry **不会进入 client 模块表**，它的 `apply` / `slots.register` 不会执行。

这正好对应两个包的入口注册代码：

- `dsh-client-ui-plugin-manager/src/client/index.ts:2` 注释 “Plugins entry of the sidebar”；`:167-168` 调 `ctx.slots.inject('sidebar.panellist', ...)` 并注册 sidebar entry。
- `dsh-client-ui-schedule/src/client/index.ts:120` 调 `ctx.sidebarRightTabs.register(...)`；`:205-213` 注册 `sidebar.right.pane.tab/title`；`:240-241` 注册 `sidebar.panellist`；`:279-287` 注册 session row 的 leading/hover 座位。

所以两个 bundle 不加载时，这些注册不会发生，入口自然消失。

### 3.4 运行时 A/B

两个临时服务都指到 `home1`：

| 组 | 命令 | 端口 | 页面 |
|---|---|---|---|
| test（profile patch） | `dsh --profile test --port 18099 --no-open` | 127.0.0.1:18099 | `D:\dsh_dev\.cache\v15-probe\page-test.html`（39,919 B） |
| control（默认 web） | `dsh web --port 18098 --no-open` | 127.0.0.1:18098 | `D:\dsh_dev\.cache\v15-probe\page-control.html`（41,120 B） |

解析页面内联的 `globalThis["__DSH_BOOT__"]`，结果在 `D:\dsh_dev\.cache\v15-probe\boot-compare.json`：

- `:3-4` test entries 数量 **73**；
- `:82-83` control entries 数量 **75**；
- test 的 entries 中没有 `@deepseek-ai/dsh-client-ui-plugin-manager`，也没有 `@deepseek-ai/dsh-client-ui-schedule`；
- control 两者都有；
- 除这两条外，其余 73 条完全一致；`ui-sidebar` 仍在，`ui-settings-plugin-inventory` 也仍在。
- test 页面里仍能搜到 5 次 `plugin-manager` 字样，但都是其他 entry 的 `inject` 数组（例如设置壳声明它依赖 plugin-manager 服务），不是 boot entry。

**结论：** profile 级 `cordis.patch.yml` 足以让两个 client bundle 从启动图里消失，不需要替换 web-app bundle，也不需要改 asar。

### 3.5 边界与最小改动

- 严格说，本次没有拿到 DOM 截图；证据是“boot graph 少两条 + 两个包的注册代码不执行”。这两条合起来足以解释入口消失，但不是像素级验证。**2026-12-03 补测**：已拿到 DOM/截图与 5-id boot（`sidebar-min5-settings.png`、`dom-min5-settings.html`、`boot-min5.json`），见 `docs/specs/v1.5-desktop-distribution.md` §6.3。
- `ui-sidebar` 本身未禁用，所以侧栏容器仍在；去掉的是侧栏里的 Plugins 入口，以及 schedule 的右侧 tab / 会话行入口。
- ~~如果还要隐藏设置里的插件清单页，需要再禁用 `ui-settings-plugin-inventory` 对应 entry~~ **后续补测更正（2026-12-03）**：真正提供设置“内置插件”tab 的是 `ui-settings-plugins`（`@deepseek-ai/dsh-client-ui-settings-plugins`），不是 `ui-settings-plugin-inventory`；后者只是隐藏的库存页。禁 `ui-settings-plugin-inventory` 后 tab 仍在，禁 `ui-settings-plugins` 后 tab 才消失。以 `docs/specs/v1.5-desktop-distribution.md` §6 为准。
- 如果未来某个 DSH 版本把这两个包合并进别的 bundle，或改了 entry id，需要按 `--dump-config` 的实际 id 重新确认；当前 0.2.2-rc.5 下 id 就是 `ui-plugin-manager` / `ui-schedule`。
- 不需要自定义 web-app bundle 替换 `dsh-web-app`；这是“patch 可行”时的最小改动。只有 patch 机制被移除或 entry 不可 patch 时，才需要自定义 bundle。

## 4. 首启 key：能否不登录直接进“添加 API Key”？

### 4.1 welcome 的默认分支

`app.asar!lib/welcome/welcome.js` 是 231,838 B 的单行 bundle。关键组件 `function ca({api:u})` 从偏移 **224441** 开始，初始 state 是：

```js
const [j, fe] = q.useState("entry")
```

即默认渲染 `entry` 页，而不是登录页。

`entry` 页有两个按钮：

- `id: "sign-in"`：主按钮，调 `L()` 开始登录；
- `id: "api-key"`：次按钮，`onClick` 调 `Ne("key")`，直接切到 key 表单。

这里没有“先登录才能点 API Key”的门槛；`Ne("key")` 只是本地视图切换。

### 4.2 key 表单与“稍后配置”

key 表单：

- 容器 `id: "key-form"`；
- 输入 `id: "key-input"`；
- 保存 `id: "save-key"`，调 `Re()` → `await u.saveApiKey()`；
- 校验 `/^[\x21-\x7e]+$/`，并拒绝引号/环境变量赋值这类字符；
- `id: "skip-key"` 的文案是 `welcomeKeyLater`（英文 “Set up later”），调 `ue()` → `await u.skip()`；
- `id: "back-to-login"` 返回 `entry` 页。

主进程行为：

- `lib/main.js:16011-16012`：`needsWelcome = !loggedIn && !hasApiKey`；
- `lib/main.js:21593-21608`：`openInitialWindow` 在既未登录又无 key 时 `showWelcome`；
- `lib/main.js:21572`：`skip: enterWorkspace`；
- `lib/main.js:21513-21524`：`enterWorkspace` 导航主窗口、置 `enteredWorkspace = true`、关闭 welcome；
- `lib/main.js:21565-21570`：`saveApiKey` 成功后也走 `enterWorkspace`；
- `lib/main.js:21580-21585`：welcome 窗口关闭时若 `enteredWorkspace === false`，则 `app.quit()`。

文案在 `lib/main.js:12945-12975`（en）与 `:13138+`（zh）：`welcomeApiKey = "Add API Key"`、`welcomeKeyLater = "Set up later"`、`welcomeKeyBack = "Back to sign in"`。welcome 页面本身由 `lib/main.js:16138` 的 `loadFile(app.getAppPath()/renderer/welcome.html)` 加载。

### 4.3 结论

**可以不登录进入“添加 API Key”表单。** 默认入口就是 `entry` 二选一页，点次按钮 `Add API Key` 即进入表单；保存 key 或点 `Set up later` 都会进工作区。

两点行为差异要写进发行说明：

- 点 **Set up later**：进入工作区，但不保存 key；如果仍未登录，下次启动仍满足 `needsWelcome`，welcome 会再次出现。
- 直接点窗口关闭按钮：`enteredWorkspace` 仍为 false，会 `app.quit()`，不是“关掉欢迎页继续用”。

## 5. 更新影响：electron-updater 替换什么？

### 5.1 更新器是完整 NSIS 安装器，不是增量补丁

证据链：

- `app.asar!package.json:13` 依赖 `electron-updater ^6.8.9`；
- `:20` `dshDesktopUpdateChannel: "nightly"`；
- `resources\app-update.yml:1-7`：`provider: generic`、`url: https://download.deepseek.com/dsh-desk/feeds/win-x64/`、`channel: nightly`、`updaterCacheDirName: "@deepseek-aidsh-desktop-updater"`；
- `lib/main.js:14723` 构造 `DesktopUpdateCoordinator`，`enabled = app.isPackaged && existsSync(resources/app-update.yml)`，channel 默认 nightly；
- `:14738-14739` `autoDownload = false`、`autoInstallOnAppQuit = false`；
- `:14883-14904` `install(version)` 先 `beforeRestart`，置 `release = { kind: 'handed-off' }`，然后 `this.updater.quitAndInstall(true, true)`；
- `:20724-20741` 安装前：`host.updateTasks('lock')`、`platformView.closeAndWait`、`backend.stop()`、`operationJournal.drain(500)`、`updateJournal.action('install-confirmed')`、`shellInstallerOwnsQuit = true`。

`app.asar!node_modules/electron-updater/out/NsisUpdater.js`：

- `:31-33` 从 provider 下载 `exe` 文件；
- `:52-57` 校验签名；
- `:101-122` `doInstall`：`args = ['--updated']`，`isSilent` 时加 `/S`，`isForceRunAfter` 时加 `--force-run`，`installDirectory` 存在时加 `/D=<dir>`，`packageFile` 存在时加 `--package-file=...`；
- `:131` `spawnLog(installerPath, args)`。

因此升级动作是 **运行 NSIS 安装器覆盖安装**，不是只替换 `app.asar` 的增量更新。

### 5.2 替换哪些文件

能确定的是：

- 安装器会覆盖安装目录内的应用文件，至少包括 `DeepSeek Harness.exe`、`resources\app.asar`、`resources\app.asar.unpacked`、`resources\runtime`、`resources\app-update.yml`，以及 Electron 的 DLL / `locales` / `*.pak` 等；
- 精确文件表由 NSIS 安装脚本决定，本次没有解包安装器，**不能给出逐文件清单**。这一点在“仍未确定”里保留。

### 5.3 profile 是否保留

profile 路径：

- `lib/main.js:7558` `DSH_HOME_DIR_NAME = '.dsh'`；
- `:7565-7567` 默认 `join(homedir(), '.dsh')`；
- `:7601-7603` `resolveDshHome`；
- `:7612-7616` profile = `join(dshHome, 'profiles', 'desktop')`。

默认是 `C:\Users\<user>\.dsh\profiles\desktop`，在 `%LOCALAPPDATA%\Programs\DeepSeek Harness` 安装目录之外。升级流程中：

- `applyRelease` 只读 runtime、迁移 legacy workspace、补缺失 profile 文件、清理旧 link projection（`lib/main.js:11492-11498`）；
- 没有删除 `profiles\desktop` 的代码；
- `initProfile` 不覆盖已有文件（`lib/main.js:11311-11326`）。

**结论：profile 会保留。** 但“保留”不等于“插件一定继续可用”：第三方 bundle 若与升级后的 runtime 不兼容，会被 `loadProfileDirectory` 跳过（`dsh-app-boot/lib/index.js:1800-1826`）；需要在发行说明里提示用户升级后检查插件兼容性。

### 5.4 有没有版本迁移/重置

- 主进程全文只有 `migrateProfileSettings` 一处 `migrat` 命中（`lib/main.js:11463-11467`）；它只把固定 legacy `pnpm-workspace.yaml` 文本重写，没有版本判断。
- 搜索 `resetProfile` / `lastVersion` / `profileVersion` 无命中。
- `normalizeShippedProfile` 仅对 installation-owned tuple 生效（`dsh-app-boot/lib/index.js:1730-1739`）；`desktop` 不匹配。
- `dropRetiredBundles` 只过滤两个 experimental bundle（`dsh-official-bundles/lib/index.js:21`）。
- `DesktopUpdateJournal`（`lib/main.js:16492-16546`）只写 update journal（`schemaVersion: 1`、version、pid、state，目录由 `DSH_DESKTOP_UPDATE_JOURNAL_DIR` 指定），不碰 profile。

**当前版本没有“版本变化就迁移/重置 profile”的逻辑。** 唯一会大幅改写 profile 的是致命错误恢复的 `sanitizeProfile`（`lib/main.js:11486-11488`、`:11432-11447`），它不是升级迁移，但升级过程若触发崩溃恢复，可能被用户感知为“插件被重置”。发行方案应把这一点列为风险，而不是常规路径。

## 6. 安装器形态

### 6.1 安装位置与注册表

安装目录：`C:\Users\s0364\AppData\Local\Programs\DeepSeek Harness`，即 `$LOCALAPPDATA\Programs`。

`D:\dsh_dev\.cache\v15-probe\installer-evidence.txt`：

- `:67-75` HKCU 卸载项：
  - key：`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\1bf39983-50d0-5fe0-9ef4-cece76f67c5e`
  - `DisplayName = DeepSeek Harness`
  - `DisplayVersion = 0.2.2-rc.5`
  - `InstallLocation = C:\Users\s0364\AppData\Local\Programs\DeepSeek Harness`
  - `UninstallString = "...\Uninstall DeepSeek Harness.exe" /currentuser`
  - `QuietUninstallString = "...\Uninstall DeepSeek Harness.exe" /currentuser /S`
- `:82-84` HKLM 无匹配项。

这符合 **per-user 安装**：装在用户目录、HKCU 注册、卸载命令带 `/currentuser`，不需要管理员权限。

### 6.2 是不是 electron-builder NSIS

直接证据：

- `installer-evidence.txt:106-108`：Uninstall exe 的 ASCII 字符串含 `Nullsoft.NSIS.exehead` 与 `Nullsoft Install System v3.04`；
- 安装目录含 `7zip-installer-COPYING.txt`、`7zip-installer-LICENSE.txt`（electron-builder 的 NSIS 7z 插件产物）、`elevate.exe`、`default_app.asar`；
- `resources\app-update.yml` 是 electron-updater 的 generic feed schema；
- `package.json` 依赖 electron-updater。

因此形态是 **electron-builder 的 NSIS 目标**（NSIS 3.04，per-user，带 7z 安装器插件）。严格说，“electron-builder”是从上述产物组合推断的，不是安装器里直接印了 builder 名字；但证据链足够强。

### 6.3 是否支持 `/S`

支持静默安装的依据：

- `QuietUninstallString` 明确带 `/S`（`installer-evidence.txt:74`），说明安装器/卸载器接受 NSIS 标准静默参数；
- 内置更新器 `NsisUpdater.js:107-110` 在 `isSilent` 时给安装器传 `/S`；
- NSIS 3.04 的标准静默安装参数就是 `/S`。

未验证的部分：没有实际运行首次安装器，`/currentuser` 与 `/S` 的组合、以及是否需要额外 `/D=` 指定目录，未做端到端测试。

## 7. 仍未确定

1. **没有做真实 Electron 首启端到端实验。** 受硬约束不能碰真实 `profiles\desktop`，且 `dsh --profile desktop` 被 CLI 拒绝；结论由 `main.js` 路径 + `initProfile` 直接调用 + `preset` profile 组合实验支撑。若要在发行前完全确认，建议在一台干净机器/独立 Windows 用户下，用临时 `DSH_HOME` 做一次真实桌面首启。
2. **没有拿到 DOM/截图。** 浏览器 headless 被沙箱拒绝；运行时证据是 `__DSH_BOOT__` 的 A/B（73 vs 75）和两个包的注册代码。入口消失的结论强，但“视觉上没有残留空白/占位”未像素级验证。
3. **NSIS 安装器的精确文件表未取得。** 只能确认“完整安装器覆盖安装目录”，不能列出每一个被替换的文件；升级后 `resources\runtime` 的版本变化也没有实测。
4. **首次安装器的 `/S` 未实测。** 结论基于 NSIS 3.04、`QuietUninstallString /S` 和 electron-updater 的调用方式，属于强证据推断。
5. **第三方 bundle 的兼容性矩阵未测。** 只验证了一个纯 Node 的 `@local/dsh-plugin-admin`；带 native 模块、peer 依赖或平台限制的插件需要在目标 runtime 上单独验证。
6. **未来版本可能改变 patch/entry 结构。** 本笔记的 UI 结论只对 0.2.2-rc.5 负责；升级后应重新跑 `--dump-config` 和 `__DSH_BOOT__` 对比。
7. **升级触发致命恢复的实际概率未测。** `sanitizeProfile` 会改写 profile，但只在崩溃恢复路径；没有做故障注入。

## 8. 证据文件与命令

临时目录：`D:\dsh_dev\.cache\v15-probe\`

| 文件 | 内容 |
|---|---|
| `init-probe-preset.json` | 直接调用 `initProfile` 的 before/after SHA-256、`unchanged: true`、`EXIT=0` |
| `config-preset.yml` | `dsh --profile preset --dump-config` 输出，含第三方 bundle 与 profile patch |
| `config-test.yml` | `dsh --profile test --dump-config` 输出，含两条 `disabled: true` |
| `page-test.html` | test profile 的首页（39,919 B），内联 `__DSH_BOOT__` |
| `page-control.html` | 默认 web profile 的首页（41,120 B），内联 `__DSH_BOOT__` |
| `boot-compare.json` | 两组 boot entries 的 id 列表与数量（73 / 75） |
| `installer-evidence.txt` | 安装目录、Uninstall 版本信息、HKCU/HKLM、app-update.yml、NSIS 字符串 |

主要命令：

```powershell
$env:DSH_HOME='D:\dsh_dev\.cache\v15-probe\home1'

# 组合树与 patch 验证
dsh --profile test  --dump-config
dsh --profile preset --dump-config

# 运行时 A/B（页面用 HTTP 拉取后解析 __DSH_BOOT__）
dsh --profile test --port 18099 --no-open
dsh web            --port 18098 --no-open
```

两个临时服务在取证后已 `job_kill`，未触碰当前 GUI。