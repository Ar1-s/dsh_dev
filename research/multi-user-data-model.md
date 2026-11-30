# DSH v2 多用户 Postgres 数据模型与安全基线（研究笔记）

> 票：#29「Postgres 用户/角色/会话模型与安全基线」 · map #22「DSH 内网服务器 v2：多用户空间隔离与管理员权限」
> 研究日期：2026-11-30 · 目标版本：DeepSeek Harness **0.2.2-rc.5**（v1 单 owner）→ v2 多用户
> 范围：给出 v2 的 Postgres schema DDL 草案（users / roles / sessions / workspaces / instances / plugin_policy / audit_events，以及落地所需的辅助表）、安全基线与可测试项、首个管理员引导、账号禁用/删除/会话撤销、v1 数据迁移映射。**不写产品代码，不替维护者拍板。**
> 与既有笔记的关系：v1 认证与容器事实以 [`docs/specs/v1-intranet-server.md`](../docs/specs/v1-intranet-server.md) §6/§11 与 [`research/dsh-auth-modes.md`](../../dsh-auth-modes/research/dsh-auth-modes.md) 为准；本文只做 v2 数据模型与安全基线，不重复论证 v1 的 token/cookie 细节。
> 标记：**[已核实]** 来自 OWASP / RFC / PostgreSQL 官方文档或本仓库 v1 规格；**[推断]** 由已核实事实推出、未做产品实测；**[未证实]** 需维护者决策或实测。DDL 已在一次性 `postgres:19-alpine` 容器执行，并对关键约束做了最小验证（见 §3.1）。

## TL;DR

- **七组核心表（八张表）+ 三张落地辅助表**：`users` / `roles` + `user_roles` / `sessions` / `workspaces` / `instances` / `plugin_policy` / `audit_events`；辅助表 `login_challenges`（登录 CSRF 预会话）、`login_attempts`（限流/审计）、`instance_credentials`（DSH token/cookie 加密存储，按拓扑可选）。**DSH 对话历史不进 Postgres**，仍在每个实例的 `$DSH_HOME/sessions`；这是“管理员能看 workspace 文件、不能看对话”的存储层边界。[推断]
- **主键用 UUIDv7**：PostgreSQL 18+ 提供 `uuidv7()`，时间有序、索引局部性好；`uuid` 是 128-bit RFC 9562 类型。若部署在 PG17，只能用 `gen_random_uuid()`（v4）或应用侧生成 v7，需显式决定。[已核实]
- **密码用 Argon2id**，PHC 字符串入库；基线参数建议 OWASP 等价最低档 `m=19456 KiB, t=2, p=1`（或 `m=47104, t=1, p=1`），在目标机器上 benchmark 到单次 <1s。登录并发必须限流（建议 2–4 个并发哈希），否则 64 MiB×50 会打爆内存。[已核实 + 推断]
- **登录会话令牌 256-bit CSPRNG，DB 只存 SHA-256**；Cookie 用 `__Host-dsh_sid`：`Secure; HttpOnly; SameSite=Strict; Path=/`，无 `Domain`，服务端 idle 30 分钟 / absolute 8 小时。**`__Host-` 与 `Secure` 都要求 HTTPS**；纯 HTTP 内网下这条基线不成立，是阻塞项。[已核实]
- **CSRF 用 synchronizer token**（每登录会话一个 256-bit token，DB 存哈希；登录页另有预会话 challenge），并对所有非安全方法校验 `Origin`/`Referer` 与 `Sec-Fetch-Site`；SameSite 只当纵深防御。[已核实]
- **登录限流按账号 + 按 IP 双轨**：账号 15 分钟窗口 5 次失败起指数退避（1/2/4/8/16/30 分钟），连续 3 轮锁定后要求管理员解锁；未知用户也跑一次 dummy Argon2 以拉平时间；错误信息统一。[推断，基于 OWASP 要求]
- **DSH token/cookie 不应默认落库**：优先每用户独立 authority，让浏览器自己持有 DSH cookie；只有在“单 origin 反向代理”拓扑下才需要 `instance_credentials` 用 AES-256-GCM 加密保存 DSH cookie。无论哪种，v1 的 90 天 `dsh-auth-*` cookie 必须在切换时失效（换签名密钥/删 `client-connection/browser-session` 记录 + 重启，或换 authority），否则旧 cookie 可绕过 v2 登录。[已核实 + 推断]
- **首个管理员只能本地 CLI 或一次性 bootstrap token 创建**，条件是 `users` 表为空；用事务 + `pg_advisory_xact_lock` + `is_bootstrap_admin` 唯一部分索引防并发；禁止默认密码；首次登录强制改密；审计 `admin.bootstrap`。[推断]
- **v1 迁移的关键不是搬数据，而是别破坏路径与别留下旧凭证**：`/data/workspaces/main` 与 `SessionHeader.cwd` 保持不变；`.credentials.yaml` 的 cookie 签名密钥不导入 DB；旧 DSH cookie 全部失效；插件状态从 `profiles/web/cordis.patch.yml` 映射到 `plugin_policy`。[已核实 + 推断]
- **未决项集中在拓扑与 TLS**：隔离拓扑（每用户容器/进程 vs 共享进程）、单 origin vs 每用户子域、TLS/PWA 证书、DSH 认证接缝、provider 凭据归属、插件开关生效时机、删除保留期、管理员文件访问边界。这些不是 schema 能替维护者决定的（见 §9）。

## 1. 事实基线与边界

### 1.1 v1 的既定事实 [已核实]

- v1 是 **单 owner**：DSH 0.2.2-rc.5 只有一个 owner Peer；浏览器登录后就是 owner，绕过 RBAC；没有 logout、设备列表、外部身份接缝（见 `research/dsh-auth-modes.md`）。
- 启动 token 是进程级 43 字符凭据；`GET /?token=…` 换 `Set-Cookie dsh-auth-<hash>=…`；`Path=/; HttpOnly; SameSite=Strict`，Caddy 补 `Secure`；host-only；v1 配置为 90 天（`cookieMaxAgeDays`）。见 `docs/specs/v1-intranet-server.md:480-486`、`:571-572`。
- 撤销粒度只有“清浏览器 cookie”或“删 `client-connection/browser-session` 凭据记录并重启”——后者会让所有设备失效；仅重启只轮换启动 token，旧 cookie 仍有效。见 `docs/specs/v1-intranet-server.md:480-486` 与 `research/dsh-auth-modes.md`。
- workspace 固定 `/data/workspaces/main`；`SessionHeader.cwd` 不可变，改容器挂载路径会让旧 session 掉出 workspace；文件桥只接受 cwd == v1 根。见 `docs/specs/v1-intranet-server.md:1372-1374`。
- `dsh-home` 卷挂 `/data/dsh-home`，内含 sessions、attachments、storages、logs、profiles、`.credentials.yaml`；`.credentials.yaml` 0600，保存 cookie 签名密钥与 operator 保存的凭据；镜像只读、uid 1000；备份必须加密。见 `docs/specs/v1-intranet-server.md:1381-1389`、`:1413`。
- 插件状态在 `profiles/web/cordis.patch.yml`；全局启停影响所有客户端；运行中改插件会让相关 UI 卸载、组件状态丢失（`AGENTS.md`）。[已核实]

### 1.2 map #22 已固定的 v2 输入

- 100+ 账号；并发 10–50；内网 IP 入口；Postgres 容器；**管理员创建账号**（不做自注册/邀请/SSO/LDAP/OIDC）。
- v1 workspace 归第一个管理员；管理员可以浏览/管理用户 workspace 文件，但**不能看别人的对话**；只有管理员能全局启停插件，普通用户的插件操作必须被拒绝。
- 明确不做：公网/SaaS、管理员读对话/冒充、原生 App、计费。

### 1.3 本文的假设（需要维护者确认）

1. v2 有一个平台 Web 层负责登录、账号管理、路由/实例编排；DSH 仍是单 owner 运行时，因此“一个 DSH 实例只服务一个用户/workspace”是本文 DDL 的默认假设。若最终选共享进程，`instances` 需要改成多对多（见 §9）。
2. Postgres 18+（最好 19）；应用与 DB 同时区用 UTC；应用侧做 Argon2id 与 AES-GCM，DB 不存明文密钥。
3. 管理员是“平台管理员”，不是 DSH owner；平台不应给管理员提供读取 DSH cookie/对话的能力——这要靠存储/挂载隔离，不是 SQL 权限能解决的。拥有宿主机/DB root 的运维不在这个能力边界内，需要组织与审计控制。

## 2. 模型总览

| 表 | 作用 | 关键边界 |
|---|---|---|
| `dsh.users` | 平台账号 | 用户名小写、唯一；Argon2id PHC；状态 active/disabled/deleted；锁定计数；`session_epoch` |
| `dsh.roles` + `dsh.user_roles` | 角色 | v2 只有 admin/user；每人恰好一个（unique index 保证至多一个，应用/引导事务保证至少一个） |
| `dsh.sessions` | v2 登录会话 | 只存 token 哈希；30m idle / 8h absolute；可单条/按用户撤销 |
| `dsh.login_challenges` | 登录前预会话 | 登录 CSRF + 固定防护；登录成功即删 |
| `dsh.login_attempts` | 登录尝试流水 | 限流、审计、排查；不含密码 |
| `dsh.workspaces` | 用户文件空间 | `root_path` 是管理员可浏览的边界；`dsh_home_path` 是不可暴露的对话/附件区 |
| `dsh.instances` | DSH 运行时实例 | 默认一个 workspace 一个实例；authority、容器/进程、健康状态 |
| `dsh.instance_credentials` | DSH token/cookie 密文 | 仅反向代理拓扑需要；AES-256-GCM；按实例+kind 唯一 |
| `dsh.plugin_policy` | 全局插件开关 | 只有 admin 可改；`policy_version` 供 fan-out/审计 |
| `dsh.audit_events` | 追加写审计 | 月分区；app 角色只能 INSERT/SELECT；不含秘密 |

**不建模的东西**：DSH 对话消息、附件内容、工具输出、模型 provider 调用明细。它们留在 `$DSH_HOME`；Postgres 只存归属/路径/审计指针。这样“管理员看文件但看不到对话”不依赖应用层自觉，而依赖卷与文件服务不挂 `dsh_home_path`。

## 3. DDL 草案

### 3.1 执行与验证

- 目标：PostgreSQL 19；`uuidv7()` 需要 18+。DDL 已在一次性 `postgres:19-alpine`（digest `sha256:cac45fb483caee3668946088a1c0532db89d5285c28dbfeac889b4068296e06f`）执行通过。
- 首轮验证（同一草案）：插入首个 admin / role / workspace / instance / plugin / audit 成功；第二个 `is_bootstrap_admin=true` 被唯一部分索引拒绝；`idle_expires_at > absolute_expires_at` 被 CHECK 拒绝；`dsh_app` 插入 audit 成功、UPDATE audit 被拒。
- 最终复验（修正 `instances` 唯一约束与授权后）：DDL 与 GRANT 全部执行通过；`uuid_extract_version(id)=7`；同一 workspace 停旧实例后可插入新 authority 实例；插件 ID `@local/dsh-plugin-admin` 可插入；`dsh_app` 可 SELECT `roles`、INSERT `login_attempts`，但 UPDATE `roles` / `login_attempts` / `audit_events` 均被拒。测试容器与临时 SQL 已删除。
- 下面的 DDL 是**草案**：路径前缀 `/data/...`、超时值、角色名、分区月份都应按部署调整；`CREATE ROLE` 与授权在生产应由 DBA 单独执行，密码从 secret 注入，不写进迁移。

```sql
CREATE SCHEMA IF NOT EXISTS dsh;

CREATE TABLE dsh.roles (
  key         text PRIMARY KEY,
  name        text NOT NULL,
  description text,
  is_system   boolean NOT NULL DEFAULT true,
  CONSTRAINT roles_key_format CHECK (key ~ '^[a-z][a-z0-9_]{2,31}$')
);

INSERT INTO dsh.roles (key, name, description)
VALUES
  ('admin', '管理员', '全局管理：账号、插件、审计、用户 workspace 文件'),
  ('user',  '普通用户', '仅本人 workspace 与个人会话')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE dsh.users (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  username             text NOT NULL,
  display_name         text NOT NULL,
  password_hash        text NOT NULL,
  password_changed_at  timestamptz NOT NULL DEFAULT now(),
  must_change_password boolean NOT NULL DEFAULT true,
  status               text NOT NULL DEFAULT 'active',
  is_bootstrap_admin   boolean NOT NULL DEFAULT false,
  failed_login_count   integer NOT NULL DEFAULT 0,
  lockout_level        smallint NOT NULL DEFAULT 0,
  locked_until         timestamptz,
  last_failed_login_at timestamptz,
  last_login_at        timestamptz,
  session_epoch        integer NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid REFERENCES dsh.users(id) ON DELETE SET NULL,
  disabled_at          timestamptz,
  disabled_by          uuid REFERENCES dsh.users(id) ON DELETE SET NULL,
  disabled_reason      text,
  deleted_at           timestamptz,
  CONSTRAINT users_username_format CHECK (username ~ '^[a-z0-9][a-z0-9._-]{2,31}$'),
  CONSTRAINT users_password_is_argon2id CHECK (password_hash LIKE '$argon2id$%'),
  CONSTRAINT users_counters_nonnegative CHECK (failed_login_count >= 0 AND lockout_level >= 0),
  CONSTRAINT users_status_timestamps CHECK (
    (status = 'active'   AND disabled_at IS NULL     AND deleted_at IS NULL)
    OR (status = 'disabled' AND disabled_at IS NOT NULL AND deleted_at IS NULL)
    OR (status = 'deleted'  AND deleted_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX users_username_lower_uidx ON dsh.users (lower(username));
CREATE UNIQUE INDEX users_one_bootstrap_admin_uidx ON dsh.users (is_bootstrap_admin)
  WHERE is_bootstrap_admin;
CREATE INDEX users_status_idx ON dsh.users (status) WHERE status <> 'deleted';

CREATE TABLE dsh.user_roles (
  user_id    uuid NOT NULL REFERENCES dsh.users(id) ON DELETE CASCADE,
  role_key   text NOT NULL REFERENCES dsh.roles(key) ON DELETE RESTRICT,
  granted_at timestamptz NOT NULL DEFAULT now(),
  granted_by uuid REFERENCES dsh.users(id) ON DELETE SET NULL,
  PRIMARY KEY (user_id, role_key)
);
-- v2 只有 admin/user 两种角色，每人恰好一个；至少一个由应用/引导事务保证。
CREATE UNIQUE INDEX user_roles_one_per_user_uidx ON dsh.user_roles (user_id);

CREATE TABLE dsh.login_challenges (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  token_hash  bytea NOT NULL,
  csrf_hash   bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  ip          inet,
  user_agent  text,
  CONSTRAINT login_challenges_hashes CHECK (octet_length(token_hash) = 32 AND octet_length(csrf_hash) = 32),
  CONSTRAINT login_challenges_expiry CHECK (expires_at > created_at)
);
CREATE UNIQUE INDEX login_challenges_token_hash_uidx ON dsh.login_challenges (token_hash);
CREATE INDEX login_challenges_open_idx ON dsh.login_challenges (expires_at) WHERE consumed_at IS NULL;

CREATE TABLE dsh.sessions (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id             uuid NOT NULL REFERENCES dsh.users(id) ON DELETE CASCADE,
  token_hash          bytea NOT NULL,
  csrf_hash           bytea NOT NULL,
  session_epoch       integer NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  last_seen_at        timestamptz NOT NULL DEFAULT now(),
  idle_expires_at     timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at          timestamptz,
  revoke_reason       text,
  revoked_by          uuid REFERENCES dsh.users(id) ON DELETE SET NULL,
  ip                  inet,
  user_agent          text,
  auth_method         text NOT NULL DEFAULT 'password',
  CONSTRAINT sessions_hashes CHECK (octet_length(token_hash) = 32 AND octet_length(csrf_hash) = 32),
  CONSTRAINT sessions_epoch_nonnegative CHECK (session_epoch >= 0),
  CONSTRAINT sessions_time_order CHECK (
    idle_expires_at > created_at
    AND absolute_expires_at > created_at
    AND idle_expires_at <= absolute_expires_at
  ),
  CONSTRAINT sessions_auth_method CHECK (auth_method IN ('password')),
  CONSTRAINT sessions_revocation CHECK (revoked_at IS NULL OR revoke_reason IS NOT NULL)
);
CREATE UNIQUE INDEX sessions_token_hash_uidx ON dsh.sessions (token_hash);
CREATE INDEX sessions_user_active_idx ON dsh.sessions (user_id, last_seen_at DESC) WHERE revoked_at IS NULL;
CREATE INDEX sessions_expiry_idx ON dsh.sessions (idle_expires_at) WHERE revoked_at IS NULL;

CREATE TABLE dsh.login_attempts (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username_normalized text NOT NULL,
  user_id             uuid REFERENCES dsh.users(id) ON DELETE SET NULL,
  ip                  inet,
  attempted_at        timestamptz NOT NULL DEFAULT now(),
  success             boolean NOT NULL,
  failure_reason      text,
  user_agent          text,
  CONSTRAINT login_attempts_reason CHECK (success OR failure_reason IS NOT NULL)
);
CREATE INDEX login_attempts_user_time_idx ON dsh.login_attempts (username_normalized, attempted_at DESC);
CREATE INDEX login_attempts_ip_time_idx ON dsh.login_attempts (ip, attempted_at DESC);
CREATE INDEX login_attempts_time_idx ON dsh.login_attempts (attempted_at);

CREATE TABLE dsh.workspaces (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  owner_user_id  uuid NOT NULL REFERENCES dsh.users(id) ON DELETE RESTRICT,
  name           text NOT NULL,
  slug           text NOT NULL,
  root_path      text NOT NULL,
  dsh_home_path  text NOT NULL,
  status         text NOT NULL DEFAULT 'active',
  is_legacy_v1   boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES dsh.users(id) ON DELETE SET NULL,
  disabled_at    timestamptz,
  deleted_at     timestamptz,
  CONSTRAINT workspaces_name CHECK (length(name) BETWEEN 1 AND 100),
  CONSTRAINT workspaces_slug CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,63}$'),
  CONSTRAINT workspaces_paths CHECK (
    root_path ~ '^/data/workspaces/[A-Za-z0-9._/-]+$'
    AND dsh_home_path ~ '^/data/dsh-home(/[A-Za-z0-9._-]+)*$'
    AND root_path NOT LIKE '%..%'
    AND dsh_home_path NOT LIKE '%..%'
    AND root_path <> dsh_home_path
  ),
  CONSTRAINT workspaces_status CHECK (
    (status = 'active' AND disabled_at IS NULL AND deleted_at IS NULL)
    OR (status = 'disabled' AND disabled_at IS NOT NULL AND deleted_at IS NULL)
    OR (status = 'pending_purge' AND deleted_at IS NOT NULL)
    OR (status = 'deleted' AND deleted_at IS NOT NULL)
  ),
  UNIQUE (root_path),
  UNIQUE (dsh_home_path),
  UNIQUE (owner_user_id, slug)
);
CREATE INDEX workspaces_owner_idx ON dsh.workspaces (owner_user_id);

CREATE TABLE dsh.instances (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id   uuid NOT NULL REFERENCES dsh.workspaces(id) ON DELETE CASCADE,
  kind           text NOT NULL,
  status         text NOT NULL,
  authority      text NOT NULL,
  dsh_version    text NOT NULL,
  dsh_home_path  text NOT NULL,
  container_id   text,
  pid            integer,
  started_at     timestamptz,
  stopped_at     timestamptz,
  last_health_at timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz,
  CONSTRAINT instances_kind CHECK (kind IN ('container', 'process', 'shared')),
  CONSTRAINT instances_status CHECK (status IN ('provisioning', 'running', 'stopped', 'failed', 'deleting')),
  CONSTRAINT instances_authority CHECK (authority <> '' AND authority !~ '\s' AND authority !~ '/'),
  CONSTRAINT instances_running CHECK (status <> 'running' OR started_at IS NOT NULL),
  CONSTRAINT instances_container CHECK (kind <> 'container' OR status <> 'running' OR container_id IS NOT NULL),
  CONSTRAINT instances_process CHECK (kind <> 'process' OR status <> 'running' OR pid IS NOT NULL),
  UNIQUE (authority)
);
CREATE UNIQUE INDEX instances_one_live_per_workspace_uidx ON dsh.instances (workspace_id)
  WHERE status IN ('provisioning', 'running');
CREATE UNIQUE INDEX instances_container_uidx ON dsh.instances (container_id)
  WHERE container_id IS NOT NULL;

CREATE TABLE dsh.instance_credentials (
  instance_id uuid NOT NULL REFERENCES dsh.instances(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  ciphertext  bytea NOT NULL,
  nonce       bytea NOT NULL,
  key_id      text NOT NULL,
  authority   text NOT NULL,
  issued_at   timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz,
  rotated_at  timestamptz,
  PRIMARY KEY (instance_id, kind),
  CONSTRAINT instance_credentials_kind CHECK (kind IN ('dsh_cookie', 'dsh_bootstrap_token')),
  CONSTRAINT instance_credentials_nonce CHECK (octet_length(nonce) = 12),
  CONSTRAINT instance_credentials_ciphertext CHECK (octet_length(ciphertext) >= 17),
  CONSTRAINT instance_credentials_expiry CHECK (expires_at IS NULL OR expires_at > issued_at),
  CONSTRAINT instance_credentials_token_ttl CHECK (kind <> 'dsh_bootstrap_token' OR expires_at IS NOT NULL)
);
CREATE INDEX instance_credentials_expiry_idx ON dsh.instance_credentials (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE TABLE dsh.plugin_policy (
  plugin_id      text PRIMARY KEY,
  enabled        boolean NOT NULL,
  policy_version bigint NOT NULL DEFAULT 1,
  updated_by     uuid REFERENCES dsh.users(id) ON DELETE SET NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  reason         text,
  CONSTRAINT plugin_policy_id_format CHECK (length(plugin_id) BETWEEN 1 AND 128 AND plugin_id !~ '\s'),
  CONSTRAINT plugin_policy_version CHECK (policy_version > 0)
);

CREATE TABLE dsh.audit_events (
  id             uuid NOT NULL DEFAULT uuidv7(),
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  actor_user_id  uuid REFERENCES dsh.users(id) ON DELETE SET NULL,
  actor_username text,
  action         text NOT NULL,
  target_type    text NOT NULL,
  target_id      text,
  outcome        text NOT NULL,
  ip             inet,
  user_agent     text,
  request_id     text,
  detail         jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (occurred_at, id),
  CONSTRAINT audit_events_action_format CHECK (action ~ '^[a-z][a-z0-9_.]{2,63}$'),
  CONSTRAINT audit_events_outcome CHECK (outcome IN ('success', 'denied', 'failure')),
  CONSTRAINT audit_events_detail_object CHECK (jsonb_typeof(detail) = 'object')
) PARTITION BY RANGE (occurred_at);

-- 生产由维护任务预建下月分区；不要用 default partition 掩盖漏建。
CREATE TABLE dsh.audit_events_2026_11 PARTITION OF dsh.audit_events
  FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');
CREATE TABLE dsh.audit_events_2026_12 PARTITION OF dsh.audit_events
  FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');

CREATE INDEX audit_events_actor_idx ON dsh.audit_events (actor_user_id, occurred_at DESC);
CREATE INDEX audit_events_action_idx ON dsh.audit_events (action, occurred_at DESC);
CREATE INDEX audit_events_target_idx ON dsh.audit_events (target_type, target_id, occurred_at DESC);
```

### 3.2 权限（生产由 DBA 执行，密码不写进迁移）

```sql
-- 角色：业务表 DML；系统角色只读；迁移/分区维护分开；审计/登录尝试只追加。
-- CREATE ROLE dsh_app LOGIN PASSWORD :'app_password';       -- 由 secret 注入
-- CREATE ROLE dsh_migrator LOGIN PASSWORD :'mig_password';
-- CREATE ROLE dsh_audit_maint NOLOGIN;

REVOKE ALL ON SCHEMA dsh FROM PUBLIC;
GRANT USAGE ON SCHEMA dsh TO dsh_app;

-- 系统角色表只读；由 migration 维护。
GRANT SELECT ON dsh.roles TO dsh_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  dsh.users, dsh.user_roles, dsh.login_challenges,
  dsh.sessions, dsh.workspaces,
  dsh.instances, dsh.instance_credentials, dsh.plugin_policy
TO dsh_app;

-- 登录尝试与审计都按追加写处理；清理由维护角色做。
GRANT SELECT, INSERT ON dsh.login_attempts TO dsh_app;
REVOKE UPDATE, DELETE, TRUNCATE ON dsh.login_attempts FROM dsh_app;

GRANT SELECT, INSERT ON dsh.audit_events TO dsh_app;
REVOKE UPDATE, DELETE, TRUNCATE ON dsh.audit_events FROM dsh_app;

-- 若使用 identity/sequence（login_attempts 有）：
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA dsh TO dsh_app;

-- 分区维护（建/删分区）只给 dsh_audit_maint 或 dsh_migrator；
-- 不要给应用角色 CREATE 权限。
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
```

要点：

- 表 owner 是 `dsh_migrator`，不是 `dsh_app`；否则 app 可 DDL，且 RLS 会被 owner 绕过（见 §5.6）。
- `audit_events` 的 `UPDATE/DELETE/TRUNCATE` 必须对 app 收回；分区被直接访问时也要确保没有授权（app 只通过父表读写）。
- 生产不要 `GRANT ALL`，不要给 `dsh_app` `SUPERUSER/CREATEDB/CREATEROLE/BYPASSRLS`。

## 4. 关键设计说明

### 4.1 为什么用 UUIDv7

- PostgreSQL 19 提供 `uuidv7([shift interval])`，时间有序；`uuidv7()` 返回 RFC 9562 v7，`uuid_extract_version()` 可验证为 7。[已核实]
- 对 100+ 账号、几百个会话/实例，UUIDv7 的索引局部性比 v4 好，且不暴露连续整数；比 bigserial 更适合分布式/未来多节点。
- **PG18+ 才有一等 `uuidv7()`**；PG17 只能 `gen_random_uuid()`（v4）或应用生成 v7。部署版本需要拍板（§9）。

### 4.2 角色：每人一个，但保留表

- map 只定义 admin/user 两种角色，因此 `user_roles` 上加 `UNIQUE (user_id)` 强制“至多一个”；“至少一个”由创建账号/引导事务保证。
- 未来要支持多角色时，删掉该唯一索引即可，表结构不用改。不要现在做权限矩阵（`permissions`/`role_permissions`）——v2 没有这个需求，过早建表会制造未使用的抽象。
- `roles` 是系统表：`admin`、`user` 不允许普通用户修改；管理员也不能删自己的最后一个 admin 角色（应用层校验 + 审计）。

### 4.3 `sessions` 不是 DSH 对话

- `dsh.sessions` 是**平台 Web 登录会话**；DSH 的对话历史在 `$DSH_HOME/sessions`，不是这张表。
- 不要把 DSH session 文件塞进 Postgres：它们含工具输出、附件引用、可能很大的 JSON；DB 只存归属/路径/审计。
- 这也意味着“管理员不能看对话”不能靠 `GRANT` 实现，而要靠：管理员文件服务只挂 `workspaces.root_path`，不挂 `instances.dsh_home_path`；容器/卷权限隔离；审计管理员文件访问。

### 4.4 `workspaces` 与 `instances`

- 默认一个 user 一个 workspace、一个 workspace 一个运行实例；`instances.workspace_id` 直接表达。
- `root_path` 是管理员可浏览/管理的文件根；`dsh_home_path` 是 DSH 私有区（sessions、attachments、storages、logs、`.credentials.yaml`），**管理员文件 API 不得接受/返回这个路径**。
- `instances_one_live_per_workspace_uidx` 保证一个 workspace 同时只有一个 provisioning/running 实例；旧 stopped/failed 行保留用于审计，但 `authority` 唯一，重建必须换 authority。**不要在 `(workspace_id, dsh_home_path)` 上做唯一约束**：同一 workspace 重建实例会复用 home，历史 stopped 行会阻塞新行；只保留 live 部分唯一索引。
- 若最终选“共享进程”，`instances` 需要 `instance_workspaces` 多对多；这是 §9 的未决项，不是当前 DDL 能覆盖的。

### 4.5 审计分区与追加写

- 月分区，PK `(occurred_at, id)` 包含分区键（PG 要求分区表的 PK/UNIQUE 包含分区键）。[已核实]
- `audit_events` 只 INSERT/SELECT；`UPDATE/DELETE/TRUNCATE` 对 app 收回。分区删除由维护角色做：`DROP TABLE`/`DETACH PARTITION`，不要 `DELETE` 大量行。
- 审计不能存密码、token、cookie、DSH launch token、provider key；`detail` 只放结构化元数据（旧值/新值、原因、请求 id）。
- 分区必须提前建；没有 default partition 时，漏建会让写审计失败——这比“悄悄写进 default 分区”更安全，但需要监控。

### 4.6 约束与竞态

- `users_one_bootstrap_admin_uidx` 是唯一部分索引：只对 `is_bootstrap_admin` 为真的行生效，保证最多一个 bootstrap admin。[已核实]
- `instances_one_live_per_workspace_uidx` 同理；但“至多一个”不等于“恰好一个”，运行态由编排器保证。
- `CHECK` 不能跨行；跨行不变量（至少一个 admin、每个用户至少一个角色、每个 workspace 至少一个实例）必须用事务/触发器/应用校验。不要在 `CHECK` 里写子查询。
- 登录失败计数用单条原子 UPDATE（`failed_login_count = failed_login_count + 1 ... RETURNING`）或 `SELECT ... FOR UPDATE`，避免并发丢计数；首个管理员用 `pg_advisory_xact_lock` + 唯一索引双保险。
- `ON DELETE RESTRICT`（workspace.owner）阻止误删仍有 workspace 的用户；`ON DELETE CASCADE` 用于 sessions/user_roles/instances 等从属行；审计 actor 用 `SET NULL` + `actor_username` 快照保留可读性。

## 5. 安全基线

### 5.1 密码：Argon2id

[OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) 的等价最低配置（任选一组，按目标硬件 benchmark，单次 <1 秒）：[已核实]

| 内存 | 迭代 t | 并行 p |
|---:|---:|---:|
| 47104 KiB (46 MiB) | 1 | 1 |
| 19456 KiB (19 MiB) | 2 | 1 |
| 12288 KiB (12 MiB) | 3 | 1 |
| 9216 KiB (9 MiB) | 4 | 1 |
| 7168 KiB (7 MiB) | 5 | 1 |

- **推荐基线 `m=19456, t=2, p=1`**：100+ 账号、10–50 并发下内存可控；登录并发用 semaphore 限制在 2–4 个哈希（19 MiB×4≈76 MiB；若用 64 MiB×4=256 MiB）。[推断]
- RFC 9106 的第一推荐是 `t=1, p=4, m=2^21`（2 GiB），第二推荐 `t=3, p=4, m=2^16`（64 MiB）；对本项目 2 GiB 不现实，64 MiB 也需评估并发内存，不要盲抄。[已核实]
- 存完整 PHC 字符串（`$argon2id$v=19$m=...,t=...,p=...$salt$hash`），每个密码唯一盐；登录成功时若参数低于当前基线则 rehash。
- 密码策略：无 MFA 时最短 **15** 字符；最长至少 64（建议 128），不要截断；允许空格/长 passphrase；不做“大小写数字符号”组合规则；可选离线弱密码表。密码哈希**不要**用 pgcrypto 的 `crypt()`（它未必是 Argon2id，且服务端可见明文）。[已核实]
- 未知用户也执行一次固定 dummy Argon2id 校验，响应时间和文案与“密码错误”一致，避免枚举。[推断，OWASP Authentication 要求 generic messages]
- 管理员重置密码：生成 20+ 字符临时密码，设置 `must_change_password=true`、`password_changed_at=now()`、撤销所有会话、`session_epoch+1`、审计；临时密码只显示一次/走安全渠道，不入日志。
- 用户改密：验证旧密码 → 新哈希 → `session_epoch+1` → 撤销其他所有会话（或全部，要求重登）→ 审计。OWASP 要求在密码变更后重新认证/撤销会话。[已核实]

### 5.2 登录会话与 Cookie

- **令牌**：32 字节 CSPRNG（base64url，256-bit）> OWASP 建议的 128-bit；DB 只存 SHA-256（32 字节），不存原文；查询按 `token_hash` 唯一索引，应用再常量时间比较。令牌不进 URL、日志、审计、错误页。[已核实 + 推断]
- **Cookie**：`__Host-dsh_sid=<token>; Path=/; Secure; HttpOnly; SameSite=Strict`；无 `Domain`；无 `Max-Age`（浏览器会话 cookie），过期由服务端控制。[已核实]
- `__Host-` 前缀要求 `Secure`、`Path=/`、无 `Domain`；**纯 HTTP 下不能使用**，也不能设 `Secure`。这是 TLS 决策的硬约束（§9）。[已核实]
- 生命周期：idle 30 分钟、absolute 8 小时（办公低风险场景的 OWASP 常见值）；`last_seen_at` 最多每 5 分钟写一次，滑动 `idle_expires_at`；管理端可配置。[已核实 + 推断]
- 登录成功：**删除 `login_challenges` 行，创建全新 session id/token**；禁止复用预会话 id（session fixation）。[已核实]
- 退出：`UPDATE sessions SET revoked_at=now(), revoke_reason='logout'`；清 cookie；响应 `Cache-Control: no-store`；可加 `Clear-Site-Data: "cache", "cookies", "storage"`（同 origin 专用时）。[已核实]
- 会话撤销：单条（设备列表/退出该设备）、按用户（管理员禁用/改密/角色变更）、全部（应急）。改密/角色变更/禁用必须撤销或 bump `session_epoch`，使旧 cookie 立即 401。[推断]
- 认证查询必须同时检查：`revoked_at IS NULL`、`idle_expires_at > now()`、`absolute_expires_at > now()`、`s.session_epoch = u.session_epoch`、`u.status='active'`。
- 不在 localStorage/sessionStorage 存 token；HttpOnly 是硬要求；SameSite=Strict 防跨站携带，但不替代 CSRF token。[已核实]
- 设备列表：session 行已有 ip/user_agent/created_at/last_seen_at，可直接展示；没有“设备指纹”也能按会话撤销。不要承诺“只踢丢的那台”之外的强身份。

### 5.3 CSRF

- **同步器 token**：登录会话创建时生成 256-bit CSRF secret，DB 存 SHA-256；页面通过 `<meta name="csrf-token">` 或隐藏字段下发；所有非安全方法要求 `X-CSRF-Token`，服务端哈希后与 `sessions.csrf_hash` 常量时间比较。[已核实]
- **登录 CSRF**：`login_challenges` 行 + 预会话 cookie（`__Host-dsh_login`，短 TTL，同样 Secure/HttpOnly/SameSite=Strict）；登录表单带 challenge token；成功后删 challenge、发新 session。不要用“登录后把预会话升级成正式会话”的做法。[已核实]
- **Origin/Referer**：对所有 POST/PUT/PATCH/DELETE 校验 `Origin` 等于规范 origin；缺失时校验 `Referer`；两者都缺失则拒绝。`Sec-Fetch-Site` 只接受 `same-origin`（顶层导航 `none` 不适用于状态变更）。[已核实]
- SameSite=Strict 是纵深防御，不是 CSRF 替代；不要因为 SameSite 就省略 token。[已核实]
- 禁止状态变更 GET；所有管理动作（建号、禁用、删除、重置密码、插件开关、文件写）都走非安全方法 + CSRF + 审计。
- 高风险动作（删除账号、改角色、批量导出）建议要求重新输入密码/二次确认；OWASP 建议敏感操作重新认证。[已核实]

### 5.4 登录限流与锁定

OWASP 要求：锁定计数器属于账号，定义阈值/观察窗口/锁定时长，优先指数退避；注意锁定造成的 DoS；记录失败与锁定。[已核实] 本文建议：

- **按账号**：15 分钟窗口 5 次失败 → `locked_until = now() + 1min`；再次触发 2/4/8/16/30 分钟；`lockout_level` 记录轮次。连续 3 轮后置为“需管理员解锁”（`locked_until` 设远未来或 `lockout_level>=3`），管理员操作清零并审计。
- **按 IP**：10 分钟 20 次失败 → 429（返回统一错误页）；登录接口全局并发 2–4 个 Argon2 校验；可加 CAPTCHA/告警作为纵深，但不作为唯一防线。
- **成功登录**：清零 `failed_login_count`、`lockout_level`、`locked_until`、`last_failed_login_at`；更新 `last_login_at`；写 `login_attempts(success=true)` 与审计。
- **失败**：原子更新计数；写 `login_attempts`（username_normalized、user_id 可空、ip、reason）；不要记录密码；对未知用户也写（user_id NULL），但响应统一。
- **禁用/删除账号**：即使密码正确也拒绝；不要通过“账号不存在”vs“密码错误”泄露状态。锁定提示可以统一为“暂时无法登录，请稍后再试或联系管理员”。
- **管理员解锁**：`failed_login_count=0, lockout_level=0, locked_until=NULL`；审计 `user.unlock`。不要提供“永久锁定”作为默认，除非维护者明确要求；否则攻击者可锁死管理员（DoS）。

### 5.5 DSH token/cookie 的加密存储

这是 v2 与 v1 最大的安全耦合点，先给结论：

- **首选：不存 DSH cookie**。每个用户独立 authority（如 `dsh-<user>.intranet` 或不同端口），浏览器直接持有 DSH 自己的 `dsh-auth-*` cookie；平台只负责签发一次性 launch token / 重定向。这样 DB 里没有可伪造 owner 的 bearer，攻击面最小。[推断]
- **次选：单 origin 反向代理**。平台代用户访问 DSH，必须持有该实例的 DSH cookie；这时才用 `instance_credentials` 加密存储。这是“把 DSH owner 凭据放进 DB”，必须按最高密级处理。[推断]
- **不建议**：把 DSH cookie 写进 Caddy 配置/环境变量/日志；v1 研究已指出这等于所有设备共享一个身份，且撤销只能换密钥。[已核实]

加密设计（`instance_credentials`）：

- 算法：AES-256-GCM；96-bit 随机 nonce（每行唯一）；AAD 至少绑定 `instance_id || authority || kind`，防止密文跨实例搬运。
- 密钥：32 字节，放 KMS/secret manager/env，**不与 DB 同库/同备份**；`key_id` 支持轮换；轮换后旧行按 `key_id` 重加密或删除。
- `dsh_cookie`：TTL 不超过 DSH cookie 剩余寿命（v1 配置为 90 天，建议 v2 缩短）；实例重启/换 authority 时删除并重新交换；用户禁用/删除立即删。
- `dsh_bootstrap_token`：优先只放内存，兑换即弃；若必须落库，TTL ≤15 分钟、一次性、`expires_at` 非空；兑换后删除。
- 绝不把明文 token/cookie 写入 `audit_events.detail`、应用日志、Caddy access log、错误响应；launch token 只允许出现在一次性 URL，兑换后立刻 302/清 referrer。
- 为什么不用 pgcrypto：PG 官方明确说列加密在服务端解密，明文和密钥会短暂出现在 DB 服务器，不能防“有 DB 服务器完全权限的人”；应用侧加密更符合威胁模型。[已核实]

**v1 切换的硬要求**：v1 的 `dsh-auth-*` cookie 是 90 天 bearer；如果 v2 仍用同一 authority + 同一 `.credentials.yaml` 签名密钥，旧 cookie 仍然有效，用户可绕过 v2 登录直接进 DSH。必须在切换时做其中之一：删除 `client-connection/browser-session` 记录并重启 DSH（全局撤销）、轮换签名密钥、或更换 authority/端口；并确认旧 cookie 在浏览器侧失效。仅“加一个 v2 登录页”不等于撤销旧 DSH cookie。[已核实 + 推断]

### 5.6 授权边界：管理员能看什么

- **管理员可看**：`workspaces.root_path` 下的文件（浏览/管理），账号元数据，审计，插件策略。
- **管理员不可看**：`instances.dsh_home_path`（sessions、attachments、storages、logs、`.credentials.yaml`）、DSH 对话内容、其他用户的 provider 凭据。
- 执行层：管理员文件服务只解析 `workspaces.root_path`，对 `dsh_home_path` 直接 404/403；不要用“路径前缀拼接”后交给通用文件 API（目录穿越）。每个管理员文件读写都写审计 `workspace.file_read/file_write`，带 target workspace 和相对路径，不记录文件内容。
- **插件**：只有 admin 可以 `UPDATE plugin_policy`；普通用户 API 一律 403 并写 `outcome='denied'` 审计。DB 层没有“当前用户”上下文，应用层必须查 `user_roles`；不要只靠前端隐藏按钮。
- **RBAC 在 DB 的边界**：如果只有一个 `dsh_app` 角色，DB 无法区分“管理员请求”和“普通用户请求”；RLS 只能用应用设置的 GUC 做纵深防御，不能替代应用检查。若采用 RLS：
  - `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` 后无 policy 是默认拒绝；owner 默认绕过，需 `FORCE ROW LEVEL SECURITY`；superuser/BYPASSRLS 永远绕过。[已核实]
  - policy 子查询在 READ COMMITTED 下可能看到旧权限（官方示例：`SELECT ... FOR UPDATE` 看到目标行更新、子查询仍是旧行），需要 `FOR SHARE`/锁表/security definer；FK/UNIQUE 检查还会绕过 RLS，存在 covert channel。[已核实]
  - 因此 RLS 只作为额外一层，不写进“必须通过”的基线；若用，必须给 `dsh_app` 设置 `dsh.actor_user_id`/`dsh.actor_is_admin` 并做集成测试。

### 5.7 审计字段与动作

`audit_events` 最小字段：`occurred_at`、`actor_user_id`（可空，SET NULL）、`actor_username`（快照）、`action`、`target_type`、`target_id`、`outcome`（success/denied/failure）、`ip`、`user_agent`、`request_id`、`detail`（JSON object）。[推断，基于 OWASP 日志建议]

必须审计的动作（建议命名）：

| action | 触发 |
|---|---|
| `admin.bootstrap` | 首个管理员创建/一次性 token 使用 |
| `auth.login` / `auth.logout` / `auth.login_failed` / `auth.locked` | 登录生命周期；失败含原因类别，不含密码 |
| `user.create` / `user.disable` / `user.enable` / `user.delete` / `user.unlock` | 账号管理 |
| `user.password_reset` / `user.role_change` | 凭据/权限变更 |
| `session.revoke` | 单条/按用户撤销 |
| `plugin.toggle` | 全局插件开关，含旧值/新值/policy_version |
| `workspace.file_read` / `workspace.file_write` / `workspace.transfer` | 管理员文件访问/归属转移 |
| `instance.start` / `instance.stop` / `instance.provision_failed` | 运行时 |
| `migration.v1_import` | v1 迁移一次性动作 |

规则：

- 审计是**追加写**：app 只能 INSERT/SELECT；UPDATE/DELETE/TRUNCATE 收回。`login_attempts` 同样只追加（app 无权 UPDATE/DELETE/TRUNCATE），保留期清理由维护角色执行。分区删除由维护角色执行，不能由 app 执行。
- `detail` 不能含密码、密码哈希、token、cookie、DSH launch token、provider key、文件内容；只放 id/旧值/新值/原因/请求 id。
- 审计保留期建议 180 天–1 年（按月分区，到期 DROP 分区）；具体由维护者定（§9）。备份中的审计同样加密。
- 审计写入失败时，高风险动作应失败关闭（fail closed）；至少不能“操作成功但审计丢失”。

### 5.8 数据库与运维基线

- **版本**：PG 18+（`uuidv7`）；当前官方文档是 PG 19。若用 17，改 `gen_random_uuid()` 或应用生成 v7。[已核实]
- **账号**：`dsh_app` 只 DML、无 DDL、无 SUPERUSER/CREATEDB/CREATEROLE/BYPASSRLS；`dsh_migrator` 独立；`dsh_audit_maint` 管分区。表 owner 不是 app。[已核实，GRANT/角色模型]
- **认证**：`pg_hba.conf` 用 `hostssl` + `scram-sha-256`；`password_encryption='scram-sha-256'`；客户端 `sslmode=verify-full`；不要 `trust`/`password` 明文。MySQL 式 MD5 已废弃，PG 官方明确将移除。[已核实]
- **传输**：TLS；证书校验；DB 端口只监听内网/容器网络，不暴露到用户网段。
- **静态加密**：宿主机/卷用 LUKS/dm-crypt 或云盘加密；这防“偷盘”，不防“已挂载的 root”；密钥不能只存在同一台机器。PG 官方加密章节没有内置 TDE 选项（只有密码哈希、pgcrypto、文件系统/块加密、TLS、客户端加密）；pgcrypto 列加密不能防 DB 管理员。[已核实]
- **备份**：100+ 账号的 DB 很小，建议每日 `pg_dump -Fc` + 每周全量/保留 7 天 + 4 周；若要 PITR，则 `pg_basebackup` + 连续 WAL 归档，恢复需要 base backup + WAL，且归档 WAL 含全部数据，必须加密/限权。[已核实]
- **恢复演练**：每月至少一次在隔离环境 restore；只备份不演练等于没有备份。v1 的 `.credentials.yaml` 备份也必须加密，v2 的 `instance_credentials` 密文备份与密钥分开。
- **连接/超时**：`max_connections=100`；应用池 20–40；`statement_timeout=5s`；`idle_in_transaction_session_timeout=30s`；避免长事务持有锁。10–50 并发对单实例 PG 很轻。
- **迁移**：用版本化 migration（如 `dsh_migrator` 执行），每个 migration 幂等/可回滚；不要把 `CREATE ROLE` 和业务 DDL 混在一个事务里（角色是 cluster 级）。

### 5.9 首个管理员引导

要求：没有默认密码、不能从网络匿名抢注、只能成功一次、可审计、并发安全。

推荐顺序：

1. **本地 CLI（首选）**：`dsh-admin bootstrap --username <name> --password-stdin`，要求本机 TTY/root 或容器 exec；密码从 stdin 读，不进 shell history；生成 Argon2id 哈希；事务内创建 user + role + workspace + legacy instance。
2. **一次性 bootstrap token（次选）**：部署时注入 `DSH_BOOTSTRAP_TOKEN_HASH`（SHA-256）与用户名；仅当 `SELECT NOT EXISTS (SELECT 1 FROM dsh.users)` 时接受；HTTPS + 限流；成功后写 `is_bootstrap_admin=true` 并删除/失效 token；审计。不要用固定默认密码。
3. **禁止**：SQL 里明文密码种子、`admin/admin`、公开的 `/setup` 页面、无 token 的“第一个注册者即管理员”。

事务伪代码：

```sql
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('dsh.bootstrap_admin')::bigint);
-- 应用检查：SELECT NOT EXISTS (SELECT 1 FROM dsh.users);
INSERT INTO dsh.users (username, display_name, password_hash, must_change_password,
                       is_bootstrap_admin, created_by)
VALUES (:'username', :'display_name', :'argon2id_phc', true, true, NULL)
RETURNING id AS admin_id;
INSERT INTO dsh.user_roles (user_id, role_key) VALUES (:'admin_id', 'admin');
INSERT INTO dsh.workspaces (owner_user_id, name, slug, root_path, dsh_home_path,
                            is_legacy_v1, created_by)
VALUES (:'admin_id', 'main', 'main', '/data/workspaces/main', '/data/dsh-home',
        true, :'admin_id')
RETURNING id AS workspace_id;
INSERT INTO dsh.instances (workspace_id, kind, status, authority, dsh_version,
                           dsh_home_path, container_id, started_at)
VALUES (:'workspace_id', 'container', 'running', :'authority', :'dsh_version',
        '/data/dsh-home', :'container_id', now());
INSERT INTO dsh.audit_events (actor_user_id, actor_username, action, target_type,
                              target_id, outcome, detail)
VALUES (:'admin_id', :'username', 'admin.bootstrap', 'user', :'admin_id',
        'success', jsonb_build_object('source', 'cli'));
COMMIT;
```

- `pg_advisory_xact_lock` + `users_one_bootstrap_admin_uidx` 双保险；即使两个进程同时引导，也只有一个成功。[已核实 + 推断]
- 首个管理员 `must_change_password=true`；首次登录强制改密后才可管理。
- 首个管理员自动获得 v1 workspace（`is_legacy_v1=true`），路径保持 `/data/workspaces/main` 与 `/data/dsh-home`，避免旧 session 的 `SessionHeader.cwd` 失效。[已核实]

### 5.10 账号禁用、删除、会话撤销

**禁用（默认动作）**：保留数据，立即断访问。

```sql
BEGIN;
UPDATE dsh.users
SET status='disabled', disabled_at=now(), disabled_by=:'admin_id',
    disabled_reason=:'reason', session_epoch=session_epoch+1
WHERE id=:'user_id' AND status='active';

UPDATE dsh.sessions
SET revoked_at=now(), revoke_reason='account_disabled', revoked_by=:'admin_id'
WHERE user_id=:'user_id' AND revoked_at IS NULL;

-- 若单 origin 代理持有 DSH cookie，立刻删除；若每用户 authority，需停实例/断网络。
DELETE FROM dsh.instance_credentials
WHERE instance_id IN (
  SELECT i.id FROM dsh.instances i
  JOIN dsh.workspaces w ON w.id=i.workspace_id
  WHERE w.owner_user_id=:'user_id'
);

INSERT INTO dsh.audit_events (actor_user_id, actor_username, action, target_type,
                              target_id, outcome, detail)
VALUES (:'admin_id', :'admin_username', 'user.disable', 'user', :'user_id',
        'success', jsonb_build_object('reason', :'reason'));
COMMIT;
```

还要做：停止/隔离该用户的 DSH 实例（或让网关拒绝路由）；如果 DSH 仍能直连，禁用只挡住平台登录，挡不住旧 DSH cookie——必须同时撤销 DSH 凭据/换 authority。

**删除（软删 + 延迟清理）**：

- 先禁用；保留期（建议 30 天）后硬删/清卷。硬删前导出审计需要的元数据（用户名快照已在 `audit_events.actor_username`）。
- 用户名墓碑不能超过 32 字符：用 `'deleted-' || replace(substr(id::text,1,16),'-','')`（24 字符），避免违反 `users_username_format`。
- 删除事务：`status='deleted'`、`deleted_at=now()`、`username` 墓碑、`display_name='Deleted user'`、`session_epoch+1`；撤销 sessions；workspace 置 `pending_purge`（同时 `deleted_at=now()`，否则违反 CHECK）；删 `instance_credentials`；审计 `user.delete`。
- 硬删：先删/归档 workspace 文件与 DSH home 卷，再删 `workspaces`（`owner_user_id` 是 RESTRICT，不能先删 user）；`sessions`/`user_roles` 有 CASCADE；`audit_events.actor_user_id` SET NULL，但 `actor_username` 保留。
- workspace 归属转移（`owner_user_id` 改）是单独动作，审计 `workspace.transfer`；不要用“删除用户”隐式完成。
- 备份保留：被删用户的数据可能仍在备份里；保留期/法务要求由维护者定（§9）。

**会话撤销**：

- 单条：`session.revoke`（用户退出该设备/管理员踢单设备）。
- 按用户：`session_epoch+1` + 所有行 `revoked_at`；密码重置/角色变更/禁用都用这条。
- 应急全局：所有行 revoked + 所有用户 `session_epoch+1`（谨慎；会让所有人重登）；审计。
- 撤销后旧 cookie 下次请求 401；不要只清浏览器 cookie 而留服务端行有效。

## 6. v1 → v2 迁移映射

| v1 资产/事实 | v2 落点 | 规则 |
|---|---|---|
| 唯一 owner | `users` + `user_roles('admin')`，`is_bootstrap_admin=true` | 第一个管理员；`must_change_password=true`；审计 `admin.bootstrap` |
| `/data/workspaces/main` | `workspaces.root_path`，`is_legacy_v1=true`，owner=首个 admin | **路径不变**；`SessionHeader.cwd` 不可变，改挂载路径会让旧 session 掉出 workspace（`v1-intranet-server.md:1372-1374`） |
| `$DSH_HOME`（sessions/attachments/storages/logs/profiles） | `instances.dsh_home_path` | 不进 DB；管理员文件服务不挂载；v1 卷原样保留 |
| `$DSH_HOME/.credentials.yaml` 的 cookie 签名密钥 | **不导入 DB** | 切换时删除 `client-connection/browser-session` 记录 + 重启，或轮换密钥/换 authority；否则旧 90 天 cookie 可绕过 v2 登录 |
| `.credentials.yaml` 的 provider 凭据 | 仍留 0600 的实例卷，或单独的加密 secret 表 | 不写进 `audit_events`/日志；若 v2 要“每用户 provider key”，需新增表（§9） |
| `profiles/web/cordis.patch.yml` 插件状态 | `plugin_policy(plugin_id, enabled, policy_version=1)` | 逐项迁移；未知/已卸载插件默认禁用并审计；插件全局影响所有客户端（AGENTS.md） |
| v1 `dsh-auth-*` cookie | 不迁移 | 强制重新登录；旧 cookie 必须失效（见上） |
| Caddy data/证书 | 保留 | 换 hostname/authority 会让 cookie 失效；TLS 证书连续性单独处理 |
| v1 附件/工作区文件 | 磁盘保留 | DB 只存路径/归属；附件 GC 在 v2 是单独任务（v1 无 GC） |
| v1 日志/审计 | 归档，不导入 | v2 `audit_events` 从迁移动作开始；不要把 token/cookie 导入审计 |
| v1 备份 | 迁移前快照 | 卷 + DB 一起；加密；保留回滚点 |

**切换顺序（建议）**：

1. 备份 v1 卷（`dsh-home`、`dsh-workspace`、`caddy-data`）与配置；记录当前 authority、cookie 签名密钥指纹（不导出密钥）。
2. 建 v2 DB、跑 migration、建首个管理员（本地 CLI），创建 legacy workspace/instance 行，路径保持 v1 值。
3. 停 v1 DSH 或切断其对外端口；**删除 `client-connection/browser-session` 记录 + 重启/轮换签名密钥**，确认旧 `dsh-auth-*` 全部 401。
4. 迁移插件状态到 `plugin_policy`；启动 v2 实例；验证首个管理员能进、普通用户不能进、旧 cookie 不能进。
5. 开 v2 登录；强制首个管理员改密；创建其余账号；保留 v1 快照至少一个保留期。

**回滚**：v2 schema 是新增的，v1 数据不被改写；回滚只需停 v2、恢复 v1 卷/配置。前提是迁移期间没有把 v1 的 `.credentials.yaml`/workspace 原地改写。

## 7. 可测试安全项

| ID | 验收点 | 测试方法/期望 |
|---|---|---|
| SEC-01 | Argon2id PHC | 新建/改密后 `password_hash` 以 `$argon2id$` 开头；参数 ≥ 基线；错误密码 verify 失败 |
| SEC-02 | 密码长度/不截断 | 15 字符通过、14 拒绝；128 字符可用；长 passphrase 不被截断 |
| SEC-03 | 时间枚举 | 未知用户与错误密码的响应时间/文案在统计上不可区分；未知用户也执行 dummy 哈希 |
| SEC-04 | Cookie 属性 | `Set-Cookie` 含 `__Host-dsh_sid`、`Secure`、`HttpOnly`、`SameSite=Strict`、`Path=/`、无 `Domain` |
| SEC-05 | 令牌不落库 | DB 中只有 32 字节 hash；日志/审计/错误页搜不到原文 token |
| SEC-06 | 固定防护 | 登录前后 session id/token 改变；`login_challenges` 行已删/consumed；旧预会话不能换新 session |
| SEC-07 | CSRF | 无 token/错 token 的 POST 403；跨站 Origin 403；GET 不改变状态 |
| SEC-08 | 登录 CSRF | 无 challenge 的登录 POST 拒绝；challenge 过期/复用拒绝 |
| SEC-09 | 限流/锁定 | 5 次失败后锁定；指数退避生效；成功清零；管理员解锁可恢复；按 IP 429 |
| SEC-10 | 枚举 | 未知用户/禁用/删除账号的错误文案不泄露“存在/不存在”；锁定提示不泄露密码正确性 |
| SEC-11 | 首管引导 | 有用户后 bootstrap 拒绝；并发两个 bootstrap 只成功一个；无默认密码；首登强制改密；审计存在 |
| SEC-12 | 禁用即时性 | 禁用后旧 session 下一次请求 401；DSH 凭据删除/实例隔离；审计 `user.disable` |
| SEC-13 | 删除/墓碑 | 软删后不能登录；用户名墓碑 ≤32 字符且唯一；审计 actor_username 保留；到期清理可重跑 |
| SEC-14 | 插件权限 | 普通用户 toggle 返回 403 且审计 `denied`；admin 成功且 `policy_version+1`；无“前端隐藏但 API 可调” |
| SEC-15 | 管理员文件边界 | 管理员可读 `root_path`；读 `dsh_home_path` 返回 403/404；对话列表无入口；每次访问有审计 |
| SEC-16 | 审计不可改 | `dsh_app` UPDATE/DELETE/TRUNCATE `audit_events` 被拒；INSERT/SELECT 成功；detail 无秘密 |
| SEC-17 | DB 最小权限 | `dsh_app` 不能 CREATE/ALTER/DROP；`sslmode=verify-full` 可连、非 SSL 被拒；`scram-sha-256` |
| SEC-18 | 备份恢复 | 隔离环境 restore 成功；备份加密；`instance_credentials` 密文恢复后仍需 KMS 密钥才能解 |
| SEC-19 | DSH 密文 | `instance_credentials` 无明文；AAD 绑定 instance/authority/kind；删用户/实例即删行；token TTL 生效 |
| SEC-20 | 旧 cookie 失效 | 切换后带 v1 `dsh-auth-*` 请求 DSH 返回 401/无法直连；不依赖“用户清浏览器缓存” |

## 8. 规模与容量（100+ 账号，10–50 并发）

| 项 | 估算 | 结论 |
|---|---|---|
| 账号 | 100–500 | 单表很小；`lower(username)` 唯一索引足够 |
| 登录会话 | 100 用户 × 2–3 设备 ≈ 300 行 | 不需要分区；按 user_id 索引 |
| 登录尝试 | 100–1000/天 | 保留 90 天，定期删/归档；索引支撑窗口查询 |
| 审计 | 5k–20k 行/月（取决于文件访问） | 月分区；保留 180 天–1 年；DROP 分区 |
| DB 体积 | 首年 <1 GB（不含 DSH 文件） | 单实例 PG 足够；备份/恢复以分钟计 |
| 并发 | 10–50 | 应用池 20–40；`max_connections=100`；`statement_timeout=5s` |
| Argon2 内存 | 19 MiB×4≈76 MiB；64 MiB×4≈256 MiB | 限并发 2–4；benchmark 单次 <1s |
| 实例 | 100 个容器/进程是主要成本 | DB 行数可忽略；共享进程方案需改 schema（§9） |
| 备份 | 每日 dump + 每周全量；可选 PITR | 100+ 账号用 dump 足够；PITR 是加分项，不是必须 |

## 9. 未决项 / needs-info

以下必须由维护者拍板，本文不替选：

1. **隔离拓扑**：每用户容器 / 每用户进程 / 共享进程？当前 DDL 假设“一 workspace 一实例”；共享进程需要 `instance_workspaces` 多对多 + DSH 单 owner 改造，不能只加一张表。
2. **TLS 与 PWA**：公司 CA 是否能签内网 IP SAN？若只能 HTTP，`Secure`/`__Host-` 不可用，本文的会话基线不成立；需要内部 CA/反向代理证书/明确接受风险。
3. **网关拓扑**：单 origin（`/u/<name>/` 或路径路由）还是每用户子域？这决定 DSH cookie 是否必须落库，以及 cookie 命名空间/authority 绑定。
4. **DSH 认证接缝**：Caddy `forward_auth` + 上游改造、还是 cookie 注入、还是每用户 authority 直连？v1 的 token-in-URL、无 logout、无设备列表必须在这里被吸收；不要打 DSH 补丁除非接受升级成本。
5. **provider 凭据归属**：v1 `.credentials.yaml` 是 operator 级；v2 是全局共享、每用户自带、还是管理员代配？若要每用户，需新增加密表（本文未建）。
6. **插件开关生效时机**：立即 fan-out 还是下次启动？影响 `policy_version`、实例重启策略、维护窗口；插件表变更是全局的（AGENTS.md）。
7. **删除保留期与工作区归属**：软删保留多久、是否转移 workspace、对话/附件/备份何时清；法务/审计要求。
8. **管理员文件访问边界**：管理员可浏览所有用户 workspace，还是按需申请/审批？是否要求“管理员每次访问都通知用户”？本文只给审计与技术边界。
9. **会话寿命/记住我/MFA**：30m idle + 8h absolute 是否可接受？是否需要“记住我 7 天”（需单独 token/rotation）？MFA 明确不在 v2 范围，但密码-only 的风险要写进 ADR。
10. **密码重置 UX**：管理员生成临时密码（本文假设）还是用户自助（需要邮件/短信，超出内网范围）？临时密码的交付渠道。
11. **PG 版本与高可用**：PG18+ 才能 `uuidv7()`；是否接受 18/19？是否需要 PITR/流复制/备份窗口？
12. **RLS 是否采用**：如果采用，需要 GUC 约定、FORCE RLS、policy 测试；不采用则明确“应用层唯一 enforcement + DB 最小权限”。
13. **角色模型**：v2 是否永远只有 admin/user？若要“审计员/只读管理员”，现在就该把 `user_roles` 的唯一索引去掉并设计权限表，而不是以后改主键。
14. **配额/每用户资源**：100 个实例的 CPU/内存/磁盘配额、附件 GC、备份粒度；DB 不解决这些，但会影响 `workspaces/instances` 字段（如 quota_bytes）。

## 10. 来源

**一手规范/文档**

- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) — Argon2id 参数、PHC、pepper、benchmark。
- [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) — 熵、Cookie 属性、超时、轮换、撤销、日志。
- [OWASP Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html) — 密码长度、通用错误、锁定、TLS、重新认证。
- [OWASP Cross-Site Request Forgery Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) — synchronizer token、Origin/Referer、Fetch Metadata、SameSite 定位。
- [RFC 9106: Argon2 Memory-Hard Function](https://www.rfc-editor.org/rfc/rfc9106.html) — 第一/第二推荐参数。
- PostgreSQL 19 文档：
  - [UUID 类型](https://www.postgresql.org/docs/current/datatype-uuid.html)、[UUID 函数](https://www.postgresql.org/docs/current/functions-uuid.html) — `uuidv7()`、`uuid_extract_version()`。
  - [约束](https://www.postgresql.org/docs/current/ddl-constraints.html)、[部分索引](https://www.postgresql.org/docs/current/indexes-partial.html) — 唯一部分索引、FK/CHECK。
  - [分区](https://www.postgresql.org/docs/current/ddl-partitioning.html) — 分区键与 PK、分区删除。
  - [行安全策略](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) — 默认拒绝、FORCE、FK 绕过、策略竞态。
  - [GRANT](https://www.postgresql.org/docs/current/sql-grant.html) — 角色/权限模型。
  - [加密选项](https://www.postgresql.org/docs/current/encryption-options.html) — pgcrypto 服务端解密、文件系统/客户端加密。
  - [密码认证](https://www.postgresql.org/docs/current/auth-password.html) — SCRAM、MD5 废弃、`password` 明文。
  - [备份与恢复](https://www.postgresql.org/docs/current/backup.html)、[连续归档/PITR](https://www.postgresql.org/docs/current/continuous-archiving.html)。
  - [事务隔离](https://www.postgresql.org/docs/current/transaction-iso.html) — Read Committed/Repeatable Read/Serializable 重试。
  - [显式锁](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS) — advisory lock。

**本仓库**

- `docs/specs/v1-intranet-server.md`：§6.1 `:480-486`、§6.4 `:571-572`、§11.1 `:1372-1374`、§11.2 `:1381-1389`、§11.5 `:1413`、§20 插件状态。
- `research/dsh-auth-modes.md`（分支 `research/dsh-auth-modes`）：rc.5 无 logout/设备列表、撤销粒度、`.credentials.yaml` 风险、Caddy 接缝。
- `AGENTS.md`：插件表变更全局、维护窗口、测试/发布约束。

**DDL 验证记录**

- 一次性容器 `postgres:19-alpine`（digest `sha256:cac45fb483caee3668946088a1c0532db89d5285c28dbfeac889b4068296e06f`）执行本 DDL；验证了 `uuidv7()`、首管唯一部分索引、会话时间 CHECK、audit 插入成功与 app 角色 UPDATE 被拒。
- 该容器与测试 SQL 已删除；本文不包含可执行的生产密码/密钥。
