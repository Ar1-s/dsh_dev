# 共享引擎离线探针（可丢弃）

问题：固定版本的实际 Linux DSH 能否在同一目录保有两条独立 ACP 会话，并在原进程完全退出后由下一进程重新列出和恢复？这里的“独立”仅指引擎会话 ID，不指两个用户之间的授权隔离。

在 Windows PowerShell 运行：

```powershell
pwsh -NoProfile -File ./deploy/sandbox/issue83-prototype/run.ps1
```

- 本地固定镜像：`dsh-sandbox:0.2.2-rc.5-laser`，sha256:2a8ec0fe5710235edc712f93ed4bccffdcc0f6ea3dcea1b3a1238535dfc765c4。不会拉取或构建；镜像内确有 ACP 包和激光插件，但本探针不加载后者。
- 默认不启动 Docker Desktop、不改配额。Windows 可用内存不足 1.25 GiB 就退出 2，不启动试验容器；这不是产品内存门槛。试验上限 256 MiB、无额外 swap、1 CPU、64 PID、55 秒、无网无端口；一次一个容器，退出自删。只读挂载一份探针脚本，不挂载业务文件、现有 profile 或凭据。
- 两个会话共用一个空合成目录；没有账号、提示词、模型调用、插件或授权网关。JSON 输出已观察到的步骤和容器 cgroup 峰值/OOM 事件（可读时），不把容器生命周期峰值当作任务峰值或共享收益。
- 严格区分：会话 ID 恢复 ≠ 恢复有内容的业务上下文；协议握手 ≠ 工具白名单；镜像中有插件 ≠ 真实业务通过。

下一阶段仍须用固定模板和不同 SN 的合成设备 A/B，真实跑首轮 A → 冷重启 → 不重传 A，追加 B → 下载核对 A/B 两条及 A 的来源；另测真实多插件启停和上游已决的访问矩阵。这个探针不是最终定版。

## 2026-12-21 加内存与独立写表验证

- 同一镜像离线 ACP 用 384 MiB 内存、512 MiB 内存+swap 总上限复跑，5 项通过；峰值 396091392 B，触顶次数、OOM、容器 swap 峰值均 0。Linux VM 有 2 GiB swap，并未被本轮使用；见 [换页资料](swap-notes.md)。
- [独立写表探针](laser-build-smoke.py)使用同一镜像，禁网、1 CPU、192 MiB 内存、256 MiB 内存+swap 总上限、35 秒；只读挂脚本到 /probe.py，以 python3 /probe.py 运行。它生成最小合成模板（K 列宽 41.4）和 A/B PNG，直接调用镜像内真实 Python 写表器。两个独立 Python 进程依次输出 A、追加 B；重新打开两份 XLSX，A 原字段保留且 B 只新增一次，两张图片的 K3/K4 锚点正确。首次不含 K 列宽的极简模板触发 AttributeError，补上列宽后通过。
- 这个写表夹具不加载 ACP 或插件编排，也不测真实模板、模型识图、功率公式/渲染、文件下载、带上下文续作或账号权限。镜像内无独立 soffice/libreoffice 命令；上层代码通过 officeKit，请以实际 profile 注入后实跑判定，不以缺命令判渲染失败。

## ACP 插件接线与渲染预检

- [配置探针](acp-plugin-config.mjs)在临时 ACP profile 装入镜像里的工艺插件 0.2.0，实际调用 dsh --dump-config 成功。激光插件配置行存在；默认 ACP 不带 office-kit 行，仍有通用文件和 shell 工具配置行，不能据此宣称工具白名单成立。配置行不等于运行时服务已注册或被调用。
- 镜像实际包含 Office 提供者、LibreOffice Kit 及 WASM 包。[渲染探针](acp-office-smoke.mjs)在独立临时 ACP profile 手动挂载 Office 提供者，调用真实插件的渲染函数，将合成 XLSX 的 A1:B2 渲染到两个 PNG 槽位，并检查 PNG 文件签名；不涉及项目资料、模型或真实业务。脚本静态检查通过，执行前 Windows 可用 956952 KiB，低于本轮预检线 1100000 KiB，实际未启动这个渲染容器。
- 复跑使用上述固定镜像，只读挂载对应脚本为 /probe.mjs；无网络、1 CPU、UID/GID 1000，配置检查限 384 MiB + 128 MiB swap、30 秒，渲染限 512 MiB + 128 MiB swap、50 秒。保持单容器串行，不更改宿主配置。

### 512 MiB 实跑更新

配置了 [宿主看门狗](run-office-guarded.ps1) 后实跑：低于或等于 384 MiB 可用物理内存、读数失效或 55 秒超时即结束本轮；容器自身另有超时与 512 MiB / 128 MiB swap 硬限。采样不是瞬时保证。仅操作本次新建且核对 ID 的容器，不修改系统分页、Docker 全局配置或 PowerShell 策略。

1. 初版启动回调没有触发，内部 42 秒超时；无 OOM。改成检查插件激活即运行后，真实渲染调用明确报告缺可用字体，容器未触顶。
2. 只读挂载本机 Arial 单文件后，检查插件已运行，但容器内存峰值 512 MiB、swap 峰值 128 MiB、OOM/OOM kill 各 1，Docker 确认 OOMKilled。Windows 可用采样最低 438108 KiB，未触发宿主急停。两个 PNG 均未验证。字体不入仓、不分发。
3. 暂不提高限额。下一步可先评估将渲染移出 ACP 进程，错峰单独运行小型渲染任务，单表、低 DPI 验证；不得将其说成原默认 DPI、双表或业务链通过。
