# 自定义前端 + 网关驱动 DSH：外部协议与先例（研究笔记）

> 日期：2026-12-18 · 调查人：lead（研究子代理 acp-external 多次失败后由主会话接手完成）
> 配套内部笔记：`docs/research/dsh-custom-frontend-internals.zh.md`（rc.5 源码逐条核实，Q1–Q6）
> 来源纪律：一手 = npm registry 官方元数据 / DSH 包源码与 README；二手 = 技术文章（明确标注）。官方站点 agentclientprotocol.com 与 raw.githubusercontent.com 本机网络不可达（超时/ECONNRESET），已如实记录，未用二手冒充一手。

## TL;DR

- ACP 是「编辑器 ↔ coding agent」的标准协议（官方 SDK 描述原文），stdio JSON-RPC、一连接多 session、每 session 独立 cwd——**网关扮演 editor 角色完全符合协议假设**；协议本身无认证、无多用户概念，隔离必须由平台层补。
- DSH 官方 npm 已到 **0.3.0-rc.3（latest）/ 0.3.0-rc.4（next）**，MIT 许可；0.3.0 依赖清单**仍无任何多用户/认证包**，liveshare 仍是 experimental——单 owner 架构在新线未变（行号/接缝需重验）。
- 未找到「单进程多租户 agent 服务器」的可靠先例；业界多用户 agent 服务主流仍是每用户一进程/容器（与 v2 现行设计一致）。

## 1. ACP 协议（一手 + 二手佐证）

**一手**：
- npm `@agentclientprotocol/sdk` latest = **2.15.0**，Apache-2.0，repo `github.com/agentclientprotocol/typescript-sdk`；官方描述：「a protocol that standardizes communication between *code editors* … and *coding agents*」（registry.npmjs.org 查询，2026-12-18）。
- DSH rc.5 的 ACP 实现固定 `@agentclientprotocol/sdk@1.4.0`（dsh-acp package.json:34-49，内部笔记 Q1）；实现面：initialize/authenticate(no-op)/session/new|list|resume|close|setConfigOption/prompt/cancel + session/update 通知 + session/requestPermission（仅 allow-once/reject-once）；**无 fs/terminal 客户端能力**（文件/终端全在服务端 host 平面）；ndJSON over stdio，连接断 = 全量 teardown（内部笔记 Q1 逐行引用）。

**二手佐证**（与一手实现一致，仅作旁证）：
- [ACP 与 JSON-RPC 自动化接入（博客园）](https://www.cnblogs.com/znlgis/p/22541031)：stdio ndJSON、一连接多 session、自动化 server 定位。
- [Agent Client Protocol：AI 编程 Agent 与编辑器的标准（腾讯云社区）](https://cloud.tencent.com/developer/article/2689476)：session/new 带 cwd+mcpServers、同连接并发多 session。
- [ACP Explained（agxmart）](https://agxmart.hashnode.dev/agent-client-protocol-explained-how-acp-works-acp-vs-mcp-and-what-v2-changes)：cwd 必须绝对路径。

**对网关模式的含义**：协议假定单客户端本地信任（editor=唯一客户端）。多用户网关 = 网关做 editor、用户连网关；**认证、按用户路由 session、隔离全部是网关自己的责任**，协议不提供。requestPermission 的一次性语义意味着审批 UI 也要网关自建。

## 2. DSH 官方状态（一手：npm registry，2026-12-18 查询）

- `@deepseek-ai/dsh` dist-tags：**latest=0.3.0-rc.3，next=0.3.0-rc.4，alpha=0.3.0-alpha.1**；license=**MIT**（服务端多用户部署无许可障碍）。
- `@deepseek-ai/dsh-acp` dist-tags：latest=0.0.1-rc.1，next=0.3.0-rc.4（版本线随主包）。
- **0.3.0-rc.3 依赖清单核查**（registry 版本文档）：仍无用户表/认证/多租户包；`dsh-experimental-liveshare` 仍在且仍 experimental；新增 `dsh-headless`（独立包）、`dsh-session-persistence-sqlite`、`dsh-persona`、`dsh-sdk-preset`、`dsh-cua-mcp` 等。→ **单 owner + 单 DSH_HOME 架构在 0.3.0 未变**[推断：基于依赖清单，未逐行读 0.3.0 源码]。
- 本项目锁 rc.5（v2 规格 §0）；若评估 0.3.0，全部接缝行号与结论须重验（seams §7 纪律）。
- 二手版本追踪（旁证）：[deepseek-harness.site 版本页](https://deepseek-harness.site/zh/versions)、[turboai 版本追踪](https://www.turboai.dev/blog/deepseek-harness-versions)（记载 0.2.2 线 rc.1/rc.2 时间线，与 registry 现状一致方向）。

## 3. 先例（二手，检索受限如实说明）

- ACP 生态：Zed 编辑器推动，Gemini CLI 等提供 `--acp` agent 面（[dev-art 实操文](https://dev-art.vercel.app/gabrielanhaia/agent-client-protocol-by-hand-drive-gemini-acp-over-json-rpc-on-stdio-1jdj)）——均为**单用户编辑器场景**。
- 多用户 agent 服务：本轮检索未见「单进程多租户 agent 服务器」的可靠公开先例；可见模式仍是每用户进程/容器（与 v2 一致）。GitHub 直连本机不可达，开源仓库核查不充分，**此条为受限结论不是穷尽结论**。
- DSH 自身的多用户答案就是 liveshare（实验）：owner 单进程 + 外部 server 认证 viewer + 按轮次收权工具层（内部笔记 Q4 一手核实）——可视为「单进程多身份」的官方实验先例，但定位是分享协作不是租户隔离。

## 4. 对本项目的含义

1. **驱动面选型有官方背书**：ACP 就是为「程序驱动 agent」设计的，网关模式不违背协议假设；比伪造 cookie 驱动 web RPC 干净得多。
2. **隔离没有免费午餐**：协议与 DSH 都不提供多用户隔离；要么平台层接受互信前提（共享凭据/全盘读/全局插件表/单崩溃域），要么做 liveshare 式收权开发（实验级、有 run_code 逃逸口）。
3. **内存收益真实但需实测**：单进程多会话省 (N−1)×进程基线（rc.5 实测 322MiB/进程）；SDK-minimal 是更瘦的候选引擎（锁 DeepSeek 模型、精简工具），值得与 ACP full base 对比测量。
4. **版本窗口**：0.3.0 线已发布且架构未变，升级不会自动解决多用户；但升级会漂移全部 rc.5 接缝行号，维持锁版本纪律。
5. MIT 许可允许服务端部署与修改；若走 liveshare 式改造，注意其 Apache-2.0 依赖（ACP SDK）与 MIT 主包的合规标注。