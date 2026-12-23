# 人机工作室（多 Agent 共享作战室）全仓质量与安全审计报告

- **审计目标**：`D:\Antigravity\多Agent共享作战室_261130`
- **审计日期**：`2026-12-21`
- **审计方式**：只读静态代码审查 + 磁盘现场取证 + 隔离临时目录 Mock 复现
- **合规声明**：本次审计**未修改**任何现有主干业务代码、配置文件、数据库、日志或环境变量；所有复现脚本与产出文档均统一存放在本目录 `作战室体检与测试_20261221/` 内。
- **覆盖范围**：`server/`（统一托管入口、路由、适配器、配置中心、三层记忆、安全内核、MCP 代理）、`scripts/`（值守与启动脚本）、`config/`、`data/`、`memory/`（只读元数据检查，不输出任何密钥明文）。

---

## 一、高优先级隐患 Top 5

| 排名 | 编号 | 严重等级 | 所属模块 | 精确路径与行号 | 核心风险与影响 |
| :---: | :---: | :---: | :--- | :--- | :--- |
| **1** | F-19 | **高** | 控制面双平面鉴权 | [server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L631-L655)、[server/routes/settings.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/routes/settings.mjs#L172-L199) | `authenticateHumanControl` 在本机回环未携带任何令牌头时直接放行 `boss`；`POST /api/settings` 甚至完全未调用人类鉴权，同机任意进程/恶意脚本可直接改写密钥、切换工作区、发权或急停。 |
| **2** | F-07 / F-08 | **高** | 配置热重载与远端门禁 | [server/config/index.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/config/index.mjs#L152-L190)、[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L187-L215) | 配置中心多处使用非原子 `writeFileSync` 且无并发锁；`loadSecrets` 遇半写入/损坏 JSON 时静默返回 `{}`，紧接着 `saveSecrets` 会**抹除全部已有 API Key**；`remote-auth.json` 损坏时静默重置并默认 `enabled: true`（Fail-Open）。 |
| **3** | F-20 / F-21 | **高** | 动态权限收紧与写保护 | [server/routes/agents.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/routes/agents.mjs#L85-L95)、[server/core/security/grant-manager.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/grant-manager.mjs#L317-L375)、[server/core/security/grant-manager.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/grant-manager.mjs#L566-L624)、[server/core/security/file-proxy.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/file-proxy.mjs#L11-L12)、[server/core/security/file-proxy.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/file-proxy.mjs#L101-L106) | 收紧自定义成员 `maxGrantLevel`（如 `L2 → L1`）不会撤销旧票，`validateGrant` 与重启恢复均未复检上限，旧票仍可执行高危写操作；且 `config/permissions.json` 与 `control-auth.mjs` / `orchestrator.mjs` / `web-bridge.mjs` 未纳入写保护红线，持久化票据无 HMAC 完整性验签。 |
| **4** | F-01 / F-02 / F-03 | **高** | 生命周期与生产参数错配 | [server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L394-L442)、[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L1067-L1130)、[server/core/security/grant-manager.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/grant-manager.mjs#L147-L168) | `close()` / `restartServer()` / `expireGrantInternal()` 均未强杀 `activeProcesses` 中的活跃子进程；且生产实例化存在三处参数错配（漏传 `stateMachine`/`configPath`，错传 `logPath` 应为 `filePath`、`snapshotDir` 应为 `snapshotRoot`），导致 `terminate_pending` 锁失效及测试快照污染线上 `memory/snapshots/1/`（现场已累积 50 份文件）。 |
| **5** | F-14 / F-15 / F-11 | **高** | 异常兜底、交叉审查与记忆隔离 | [server/adapters/codex-adapter.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/adapters/codex-adapter.mjs#L467-L508)、[server/core/orchestrator.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/orchestrator.mjs#L841-L950)、[server/core/memory/chat-history.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/memory/chat-history.mjs#L147-L159)、[server/routes/adapter.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/routes/adapter.mjs#L132-L141) | `CodexAdapter.finish()` 丢失 `errorCode`（超时/闪退绕过故障冷却）且崩溃不计熔断预算；`runCrossReview` 缺熔断/在线预检/`topic`/自审保护与 `NaN` 边界；`GET /api/adapter/read` 未过滤 `topic`，导致 `dm:*` 私聊和 `note:self` 备忘直接泄露给 MCP Pull 客户端。 |

> **现场磁盘取证摘要**：
> - `config/permissions.json.tmp.44020.ae9b35ff`（2,095 字节）残留为孤立临时文件，佐证原子重命名中断/并发失败未清理。
> - `memory/snapshots/1/` 中已累积 50 份历史测试快照（因 `snapshotDir` 参数错配回落到默认 `memory/snapshots/`）。
> - `data/secrets.local.json`、`data/remote-auth.json`、`data/tunnel-config.json` 与 `data/runtime/mcp-*.key` 在本次审计中仅核验存在性与结构，未读取展示任何明文值。

---

## 二、分维度详细审计清单（共 23 项）

### 维度 1：统一服务托管启动 / 关闭 / 僵尸进程回收

#### F-01【高】停服与重启未强杀活跃子进程树
- **位置**：[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L1067-L1088)、[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L1105-L1130)、[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L1450-L1452)、[server/routes/settings.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/routes/settings.mjs#L542-L554)
- **触发条件**：在有活跃 `codex.exe`、`generic-cli` 或 L3 `command-proxy` 子进程运行期间触发 `/api/restart`、`/api/shutdown` 或 `SIGINT`/`SIGTERM`。
- **现状风险**：`close()` 仅执行 `activeTurnController?.abort()`、`tunnelManager.dispose()` 和 `grantManager.dispose()`（仅清理定时器），未调用 `grantManager.revokeAll()` 或等待 `activeProcesses` 强杀回执；且入口未监听 `SIGTERM`，`process.exit(0)` 容易遗留孤儿/僵尸子进程。`POST /api/shutdown` 也缺少防重入锁。
- **最小改动建议（草案）**：
```diff
--- a/server/web-bridge.mjs
+++ b/server/web-bridge.mjs
@@ -1067,7 +1067,11 @@
   const close = async () => {
     activeTurnController?.abort();
     await tunnelManager.dispose();
+    try {
+      await grantManager.revokeAll({ reason: 'server_close', actorType: 'system', actorId: 'web-bridge' });
+    } catch {}
     for (const res of sseClients.keys()) {
@@ -1450,3 +1454,6 @@
   process.on('SIGINT', () => {
     void instance.close().then(() => process.exit(0));
   });
+  process.on('SIGTERM', () => {
+    void instance.close().then(() => process.exit(0));
+  });
```

#### F-02【高】票据自动过期未强杀关联子进程（已通过 Mock 复现）
- **位置**：[server/core/security/grant-manager.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/grant-manager.mjs#L147-L168)
- **触发条件**：向某 Agent 颁发限时 L3 票据并启动长耗时子进程后，票据 TTL 到期触发 `expireGrantInternal(grantId)`。
- **现状风险**：`expireGrantInternal` 只标记 `g.revoked = true` 并取消关联审批单，未对 `activeProcesses` 中绑定该 `grantId` 的 PID 调用 `killTreeFn`，导致授权过期后子进程仍可继续在后台执行。
- **最小改动建议（草案）**：
```diff
--- a/server/core/security/grant-manager.mjs
+++ b/server/core/security/grant-manager.mjs
@@ -154,6 +154,9 @@
     if (approvalGate) {
       approvalGate.cancelByGrantId(grantId, 'grant_expired');
     }
+    void revokeGrantsAndKill({
+      targetGrantIds: [grantId], reason: 'expired', actorType: 'system', actorId: 'grant-manager',
+    }).catch(() => {});
     persistSnapshot();
```
（注：须调整 `g.revoked` 幂等顺序，避免跳过 `procsToKill` 回收。）

#### F-03【高】`createWarroomServer` 实例化参数名错配与漏传导致安全锁失效与快照污染
- **位置**：[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L394-L396)、[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L425-L442)
- **触发条件**：任何使用默认依赖调用 `createWarroomServer({ workspaceRoot: tmpDir, memoryDir: tmpMem })` 的测试或生产启动。
- **现状风险**：
  1. `createAuditLogger({ logPath: ... })`：实际参数名为 `filePath`（见 [audit-log.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/audit-log.mjs#L54)），错传导致永远写入默认 `logs/audit.jsonl`。
  2. `createFileProxy({ snapshotDir: ... })`：实际参数名为 `snapshotRoot`（见 [file-proxy.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/file-proxy.mjs#L84)），错传导致测试快照持续污染线上 `memory/snapshots/1/`（现场已有 50 个文件）。
  3. `createGrantManager(...)`：漏传 `stateMachine` 和 `configPath`，导致强杀失败时 `terminate_pending` 权限锁在生产环境下无法生效，且隔离副本仍会写穿到默认 `config/permissions.json`。
- **最小改动建议（草案）**：
```diff
--- a/server/web-bridge.mjs
+++ b/server/web-bridge.mjs
@@ -394,3 +394,3 @@
   const auditLogger =
     options.auditLogger ||
     createAuditLogger({
-      logPath: path.join(storageRoot, 'logs', 'audit.jsonl'),
+      filePath: path.join(storageRoot, 'logs', 'audit.jsonl'),
     });
@@ -425,6 +425,8 @@
     createGrantManager({
+      configPath: options.permissionsConfigPath || path.join(storageRoot, 'config', 'permissions.json'),
       workspaceRoot: activeWorkspaceRoot,
       getWorkspaceRoot,
       getAgentMaxGrantLevel,
       approvalGate,
       auditLogger,
+      stateMachine,
     });
@@ -439,1 +441,1 @@
-      snapshotDir: path.join(memoryDir, 'snapshots'),
+      snapshotRoot: path.join(memoryDir, 'snapshots'),
```

#### F-04【中】`listDescendantPids` 依赖 PowerShell 单次快照，超时返回空数组
- **位置**：[server/core/process-killer.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/process-killer.mjs#L44-L81)、[server/core/process-killer.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/process-killer.mjs#L135-L158)
- **触发条件**：高负载下 `powershell.exe Get-CimInstance Win32_Process` 超过 3s 超时，或子进程在快照与 `taskkill /T /F` 之间派生孙进程。
- **现状风险**：超时/异常静默返回 `[]`，`trackedPids` 仅包含根 PID，`verifiedTerminated` 可能产生假阳性。
- **最小改动建议**：超时或 `exitCode !== 0` 时标记 `descendantScanFailed: true`（Fail-Closed 返回 `verifiedTerminated: false`），并支持在 `taskkill` 后二次扫描子孙 PID。

#### F-05【中】`TunnelManager` 并发启停无互斥锁 + 分块解析缺行缓冲
- **位置**：[server/core/tunnel-manager.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/tunnel-manager.mjs#L194-L237)、[server/core/tunnel-manager.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/tunnel-manager.mjs#L327-L349)
- **触发条件**：连续快速点击“启动公网隧道”，或 `trycloudflare.com` URL 恰好跨两个 stdout/stderr chunk 边界到达。
- **现状风险**：并发 `start()` 会竞态覆盖 `childProc` 导致旧 `cloudflared.exe` 成为孤儿进程；未做行缓冲可能漏检公网地址导致状态长期停在 `starting`。
- **最小改动建议**：增加 `lifecycleLock` Promise 串行化 `start`/`stop`，并在 `handleChunk` 中维护 `lineBuf`（参照 `codex-adapter.mjs` 模式）。

#### F-06【低】启动器硬编码 Node 绝对路径且无启动单实例锁
- **位置**：[scripts/launch-dashboard.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/scripts/launch-dashboard.mjs#L122-L135)
- **触发条件**：更换 Node 安装目录、或双击快捷方式两次导致端口启动竞态。
- **现状风险**：写死 `D:\nodejs\node.exe`，移植到其他盘符会启动失败；双击两次可能拉起两个竞争 `18960` 的进程，且静默丢弃子进程启动错误。
- **最小改动建议**：使用 `process.execPath` 替代硬编码路径，启动前检查并记录退出码；轮询超时时弹出可读错误提示。

---

### 维度 2：配置热重载原子性与并发读写锁

#### F-07【高】配置中心非原子写入 + 损坏 JSON 静默清空全部密钥（已通过 Mock 复现）
- **位置**：[server/config/index.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/config/index.mjs#L152-L190)、[server/config/index.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/config/index.mjs#L236-L280)、[server/config/index.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/config/index.mjs#L307-L349)、[server/config/index.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/config/index.mjs#L447-L480)、[server/config/index.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/config/index.mjs#L593-L608)
- **触发条件**：写入 `secrets.local.json`（或 `agent-profiles.json`、`custom-agents.json`）中途断电/崩溃导致 JSON 截断，随后任何热重载调用 `saveSecrets` / `updateSettings`（如仅修改 `proxyUrl`）。
- **现状风险**：
  1. 全部配置文件均为直接 `fs.writeFileSync`，无临时文件 + 原子 `renameSync`，存在半写入风险。
  2. `loadSecrets()` 在 `JSON.parse` 抛错时静默返回 `{}`，随后 `saveSecrets()` 基于 `{}` 覆盖写盘，导致**原有全部 API Key 永久丢失**；`customAgentKeys` 与其他配置也无进程内读写串行锁。
- **最小改动建议（草案）**：
```diff
--- a/server/config/index.mjs
+++ b/server/config/index.mjs
+let lastGoodSecrets = null;
+function writeJsonAtomic(filePath, data, opts = {}) {
+  fs.mkdirSync(path.dirname(filePath), { recursive: true });
+  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
+  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', ...opts });
+  fs.renameSync(tmp, filePath);
+}
 const loadSecrets = () => {
   try {
     if (!fs.existsSync(secretsPath)) return {};
-    return JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
+    const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
+    lastGoodSecrets = structuredClone(parsed);
+    return parsed;
   } catch {
-    return {};
+    return lastGoodSecrets ? structuredClone(lastGoodSecrets) : {};
   }
 };
```
写入前应校验磁盘现有文件是否可解析：若文件存在但解析失败且无内存快照，应抛出 `CONFIG_CORRUPTED` 拒绝覆盖写盘并保留原文件供人工修复。

#### F-08【高】`remote-auth.json` 损坏时静默重置并默认开启远端访问（Fail-Open，已通过 Mock 复现）
- **位置**：[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L187-L215)
- **触发条件**：`data/remote-auth.json` 语法损坏、截断或 `token` 格式异常（即使用户此前已手动关闭远端访问 `enabled: false`）。
- **现状风险**：`loadOrCreateRemoteAuth` 的 `catch {}` 静默吞错后生成全新随机口令并强制设置 `enabled: true` 写回磁盘，在用户以为远端访问已关闭时意外打开 `0.0.0.0:18960` 外网入口（Fail-Open）。
- **最小改动建议**：文件**不存在**时才初始化默认配置；文件**存在但解析失败**时备份为 `.corrupt.<ts>`，内存中强制 `enabled: false`（Fail-Closed）并在控制台/设置页显式告警。

#### F-09【中】`updateSettings` 多文件更新缺乏事务回滚与并发串行化
- **位置**：[server/config/index.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/config/index.mjs#L699-L748)
- **触发条件**：同一请求同时修改密钥 + `agentProfiles` + `roomProfiles` + `workspaceRoot`，而 `saveWorkspaceConfig` 因目录不存在抛错。
- **现状风险**：前序的 `saveSecrets` / `saveAgentProfiles` / `saveRoomProfiles` 已落盘生效，后序抛错返回 HTTP 400，导致内存态与磁盘配置出现部分提交（Partial Commit）。
- **最小改动建议**：先对所有字段做校验（包括 `workspaceRoot` 存在性检查），生成待写快照后按“先写备份 -> 原子替换 -> 失败按备份回滚”执行，并用队列锁保护并发写入。

#### F-10【中】Windows `writeJsonAtomic` 偶发 `EPERM`/`EBUSY` 导致残留 `.tmp.*` 孤立文件
- **位置**：[server/core/security/grant-manager.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/grant-manager.mjs#L54-L59)、[server/core/memory/blackboard.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/memory/blackboard.mjs#L20-L25)、[server/core/memory/chat-history.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/memory/chat-history.mjs#L14-L19)、[server/core/memory/private-memory.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/memory/private-memory.mjs#L21-L25)、[server/core/security/file-proxy.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/file-proxy.mjs#L69-L74)
- **触发条件**：杀软扫描或并发读取瞬间执行 `fs.renameSync(tmpPath, filePath)`。
- **现状风险**：磁盘现场已存在孤立文件 `config/permissions.json.tmp.44020.ae9b35ff`（2,095B）；`renameSync` 失败后 `catch {}` 吞错且不 `unlinkSync(tmpPath)`，在 `grant-manager.mjs:136` 会静默丢失权限快照更新。
- **最小改动建议**：封装共享的 `safeWriteJsonAtomic`，加入有限退避重试（3 次 × 20ms）并在 `finally` 中尽力删除残留 `tmpPath`，失败时上抛至 `auditLogger` / 健康告警。

---

### 维度 3：共享 / 私有记忆隔离与一致性

#### F-11【高】`GET /api/adapter/read` 未按 `topic` 过滤，导致私聊与小记跨模型串读（已通过 Mock 复现）
- **位置**：[server/core/memory/chat-history.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/memory/chat-history.mjs#L147-L159)、[server/routes/adapter.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/routes/adapter.mjs#L132-L141)
- **触发条件**：用户在 `dm:codex`（与 Codex 私聊）、`dm:dafeiyu` 或 `note:self`（个人小记）中发消息后，任意持有 MCP 会话的 Pull 客户端调用 `warroom_read`（`GET /api/adapter/read`）。
- **现状风险**：`adapter.mjs:138` 调用 `chatHistory.getRollingWindow({ limit })` 未传 `topic`；`getRollingWindow` 在无 `topic` 参数时返回所有频道消息，直接泄露私聊与个人备忘内容。
- **最小改动建议（草案）**：
```diff
--- a/server/routes/adapter.mjs
+++ b/server/routes/adapter.mjs
@@ -132,7 +132,9 @@
     if (req.method === 'GET' && url.pathname === '/api/adapter/read') {
       const limit = Number(url.searchParams.get('limit')) || 20;
+      const allowedTopics = new Set(['general', `dm:${auth.session.agentId}`]);
       sendJson(res, 200, {
         ok: true,
         agent_id: auth.session.agentId,
         blackboard: blackboard.getAgentView(auth.session.agentId),
-        chat: chatHistory.getRollingWindow({ limit }),
+        chat: chatHistory.getRollingWindow({ limit, allowedTopics }),
       });
```
并在 `chat-history.mjs` 中支持 `allowedTopics` 白名单过滤（或严格仅返回 `general` 与调用者自己的 `dm:<agentId>`）。

#### F-12【中】三层记忆 JSON 损坏时缺乏容错与备份恢复，直接导致服务崩溃
- **位置**：[server/core/memory/blackboard.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/memory/blackboard.mjs#L47-L49)、[server/core/memory/chat-history.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/memory/chat-history.mjs#L39-L41)、[server/core/memory/private-memory.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/memory/private-memory.mjs#L73)
- **触发条件**：`blackboard.json`、`chat-history.json` 或任一 `memory/private/<id>/memory.json` 发生语法损坏。
- **现状风险**：直接裸调 `JSON.parse(fs.readFileSync(...))` 未包裹 `try/catch`，前两者会导致整个 `web-bridge.mjs` 启动失败，后者会导致对应 Agent 每次回合抛异常中断。
- **最小改动建议**：解析失败时将原文件重命名为 `.corrupt.<timestamp>` 保留取证，记录严重告警日志，并降级为安全空结构或人工修复模式。

#### F-13【中】私有记忆路径前缀校验在 Windows 下大小写敏感 + 白板 Pin 容量驱逐
- **位置**：[server/core/memory/private-memory.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/memory/private-memory.mjs#L48-L51)、[server/core/memory/blackboard.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/memory/blackboard.mjs#L318-L321)
- **触发条件**：Windows 盘符大小写差异（如 `d:\...` 与 `D:\...`）触发 `realAgentDir.startsWith(rootPrefix)` 误判；或 Agent 连续调用 16 次 `/api/adapter/pin`。
- **现状风险**：前者可能引起跨盘符格式下误拒合法访问；后者会把人类置顶的关键约束 Pin 卡片从 16 条环形队列中挤出丢失。
- **最小改动建议**：`private-memory.mjs` 复用统一的 Windows 大小写不敏感 `isPathInside` 函数；`blackboard.mjs` 应区分人类置顶与 Agent 参考 Pin 配额（禁止 Agent 驱逐人类 Pin）。

---

### 维度 4：交叉审查流转与超时 / 限流兜底

#### F-14【高】`CodexAdapter.finish()` 吞掉 `errorCode` 且崩溃不计入熔断预算（已通过 Mock 复现）
- **位置**：[server/adapters/codex-adapter.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/adapters/codex-adapter.mjs#L467-L508)、[server/adapters/codex-adapter.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/adapters/codex-adapter.mjs#L520-L606)、[server/adapters/codex-adapter.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/adapters/codex-adapter.mjs#L674-L681)
- **触发条件**：Codex 子进程输出半截后异常退出（如 exit code `137`）、空闲超时、总超时或启动失败。
- **现状风险**：
  1. `finish` 参数解构漏掉 `errorCode`，导致 `CODEX_EXIT_ERROR`、`CODEX_IDLE_TIMEOUT`、`CODEX_TOTAL_TIMEOUT`、`CODEX_SPAWN_ERROR`、`CODEX_EMPTY_OUTPUT` 全部变成 `undefined`，破坏 `orchestrator.mjs` 的 `CHANNEL_FAULT_ERROR_CODES` 分类与故障退避冷却机制。
  2. `cb.recordInvocation` 仅在 `raw.usage` 存在时执行，导致崩溃/超时循环不会累加调用次数和耗时，无法触发熔断器。
- **最小改动建议（草案）**：
```diff
--- a/server/adapters/codex-adapter.mjs
+++ b/server/adapters/codex-adapter.mjs
@@ -467,7 +467,7 @@
-      const finish = async ({ state, ok, error = '', timedOut = false, aborted = false, exitCode = null, needKill = false }) => {
+      const finish = async ({ state, ok, errorCode = null, error = '', timedOut = false, aborted = false, exitCode = null, needKill = false }) => {
@@ -493,6 +493,7 @@
         resolve({
           ok: ok && finalState === 'completed',
           state: finalState,
+          ...(errorCode ? { errorCode } : {}),
           timedOut,
@@ -674,4 +675,4 @@
-      if (cb && raw.usage) {
+      if (cb) {
         cb.recordInvocation({
           taskId: budgetId,
           durationMs: raw.durationMs,
-          inputTokens: raw.usage.inputTokens,
-          outputTokens: raw.usage.outputTokens,
+          inputTokens: raw.usage?.inputTokens || 0,
+          outputTokens: raw.usage?.outputTokens || 0,
         });
       }
```

#### F-15【高】`runCrossReview` 缺乏熔断/在线预检/`topic`/自审保护，且 `/review` 不可被 `/stop` 中止
- **位置**：[server/core/orchestrator.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/orchestrator.mjs#L841-L950)、[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L803-L817)
- **触发条件**：发起 `/review` 或调用 `runCrossReview` 时：传 `maxReworkRounds: 'abc'`（`NaN`）、传 `authorAgent === reviewerAgent`、审查方 `hakimi` 离线、或触发 `/stop` 试图终止正在进行的 `/review`。
- **现状风险**：
  1. `Math.min(2, Number('abc') ?? 2)` 返回 `NaN`（`??` 无法捕获 `NaN`），导致 `for (let round = 1; round <= NaN; ...)` 静默跳过并返回 `verdict: 'pending', ok: false`。
  2. 缺少 `circuitBreaker.checkBeforeInvoke`、`refreshAdapterHealth`、同 Agent 自审拦截与 `topic` 透传。
  3. `/review` 命令分支未绑定 `activeTurnController.signal`、未调用 `syncKernelTurnToDb`，因此 `/stop` 无法取消它，且结果不落 SQLite 消息表。
- **最小改动建议**：使用 `Number.isFinite(Number(maxReworkRounds)) ? Number(maxReworkRounds) : 2`；拦截 `author === reviewer`；在每轮循环前接入 `circuitBreaker.checkBeforeInvoke` 和 `refreshAdapterHealth`；`/review` 复用 `triggerBossOrchestration` 生命周期管理。

#### F-16【中】`DeepSeekAdapter` 对 HTTP 429 无退避重试且未区分限流错误码（已通过 Mock 复现）
- **位置**：[server/adapters/deepseek-adapter.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/adapters/deepseek-adapter.mjs#L317-L362)
- **触发条件**：DeepSeek API 返回 HTTP `429` 限流响应或瞬时网络抖动/超时。
- **现状风险**：
  1. 遇到 HTTP `429` 直接失败返回笼统的 `API_HTTP_ERROR`，既不区分 `API_RATE_LIMITED`，也不读取 `Retry-After` 做退避重试。
  2. 网络异常/超时（第 339-345 行）未设置 `errorCode`（`TIMEOUT` / `NETWORK_ERROR`）且未调用 `cb.recordInvocation`。
- **最小改动建议**：为 `429` 与 `502/503/504` 增加指数退避重试（上限 1~2 次，遵守 `abortSignal`），明确返回 `API_RATE_LIMITED` / `TIMEOUT` / `NETWORK_ERROR`，并在异常分支同样记录调用耗时到熔断器。

#### F-17【中】`GenericCliAdapter` 绕过状态机、熔断器与活跃 PID 追踪
- **位置**：[server/adapters/plugins/generic-cli.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/adapters/plugins/generic-cli.mjs#L68-L170)
- **触发条件**：启用自定义 `generic-cli` 插件成员并在群聊中调用，随后触发 `/stop` 或发生超时/输出异常。
- **现状风险**：未对接 `stateMachine`、`circuitBreaker` 和 `grantManager.registerActiveProcess`；未收集 `stderr`；`error` 事件未移除 `abortSignal` 监听器导致轻微监听器泄漏；`replace('{{prompt}}', promptText)` 仅替换首个占位符。
- **最小改动建议**：参照 `CodexAdapter` 补齐 `stateMachine` / `circuitBreaker` / `abortSignal` 清理与 `stderr` 收集，改用 `replaceAll('{{prompt}}', promptText)`。

#### F-18【中】`/api/adapter/post` 并发竞态清空全局 `inflight` + 内存容器无上限增长
- **位置**：[server/routes/adapter.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/routes/adapter.mjs#L271-L285)、[server/core/state-machine.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/state-machine.mjs#L35)、[server/adapters/antigravity-adapter.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/adapters/antigravity-adapter.mjs#L53)、[server/core/control-auth.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/control-auth.mjs#L87-L88)
- **触发条件**：Boss 正在发起一轮调度时，Pull Agent 同时通过 `/api/adapter/post` 主动 `@` 队友；或服务连续运行数周。
- **现状风险**：`adapter.mjs:282` 的 `inflight.clear()` 会把 Boss 正在进行中的打字指示状态一并清空；`stateMachine.invocations`、`antigravityAdapter.cancelledIds`、`controlAuth.sessions` 与仅写入时裁剪的 `consumedNonces` 随时间单调增长。
- **最小改动建议**：改为按当前任务 `inflight.delete(...)` 而非全局 `clear()`；为历史终止态记录增加容量上限/TTL 定期清理。

---

### 维度 5：按模型动态权限控制与边界校验

#### F-19【高】本机回环免令牌提权绕过双平面隔离 + `/api/settings` 缺鉴权
- **位置**：[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L631-L655)、[server/routes/settings.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/routes/settings.mjs#L172-L199)
- **触发条件**：同机任意非浏览器进程（包括无隔离的外部 CLI、脚本或潜在 SSRF 目标）向 `http://127.0.0.1:18960/api/grant`、`/api/stop` 或 `/api/settings` 发送不带 `X-Human-Token` / `Cookie` 的请求。
- **现状风险**：
  1. `authenticateHumanControl` 在未提供人类令牌时回落到 `isTrustedLocalRequest(req)` 直接返回 `{ ok: true, actorType: 'human', actorId: 'boss' }`，使 `control-auth.mjs` 的人类令牌与 MCP 令牌隔离形同虚设（MCP 客户端只要去掉 Bearer 头就能假冒 `boss` 发权）。
  2. `POST /api/settings` 甚至完全没有调用 `authenticateHumanControl`，可被任意能访问该接口的请求直接改写密钥或切换工作区目录。
  3. 远端开启且 `remoteAuth.enabled === true` 时，`requestHasValidToken` 也会直接放行人类控制权（缺乏独立二次口令确认）。
- **最小改动建议（草案）**：
```diff
--- a/server/routes/settings.mjs
+++ b/server/routes/settings.mjs
@@ -172,6 +172,11 @@
     if (req.method === 'POST' && url.pathname === '/api/settings') {
+      const humanAuth = authenticateHumanControl(req, url);
+      if (!humanAuth.ok) {
+        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
+        return true;
+      }
       const body = await readJsonBody(req);
```
并逐步收紧 `authenticateHumanControl`：写操作端点强制校验 `warroom_human_token` Cookie 或 `X-Human-Token` Header（仅在 HTML 首页下发 `HttpOnly; SameSite=Strict` Cookie，不再对无 Cookie 的裸回环 API 自动放行）。

#### F-20【高】收紧自定义成员 `maxGrantLevel` 后旧票仍可继续越权操作（已通过 Mock 复现）
- **位置**：[server/routes/agents.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/routes/agents.mjs#L85-L95)、[server/core/security/grant-manager.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/grant-manager.mjs#L317-L375)、[server/core/security/grant-manager.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/grant-manager.mjs#L566-L624)
- **触发条件**：先向自定义成员（如 `qwen`）签发 `L2` 写票，随后管理员将 `qwen` 的 `maxGrantLevel` 收紧为 `L1` 或 `L0`。
- **现状风险**：`PATCH /api/agents/custom/:id` 仅在 `enabled === false` 时撤权；`validateGrant` 和重启恢复均未重新调用 `getAgentMaxGrantLevel(g.agent_id)`，导致收紧后的成员在旧票到期前仍能继续执行 `L2` 写入/修改。
- **最小改动建议（草案）**：
```diff
--- a/server/core/security/grant-manager.mjs
+++ b/server/core/security/grant-manager.mjs
@@ -359,6 +359,16 @@
     const grantRank = LEVEL_RANK[g.level] ?? 0;
+    if (typeof getAgentMaxGrantLevel === 'function') {
+      const maxLv = String(getAgentMaxGrantLevel(cleanAgent) || 'L3').toUpperCase();
+      if (PERMISSION_LEVELS.includes(maxLv) && grantRank > LEVEL_RANK[maxLv]) {
+        return {
+          ok: false,
+          errorCode: 'GRANT_EXCEEDS_MAX_LEVEL',
+          error: `成员权限上限已收紧为 ${maxLv}，当前 ${g.level} 票据已失效`,
+        };
+      }
+    }
     if (grantRank < reqRank) {
```
并在 `agents.mjs` 检测到 `maxGrantLevel` 降低时同步调用 `grantManager.revokeAgent(...)`。

#### F-21【高】安全关键文件未全量纳入写保护红线 + 持久化票据无完整性验签
- **位置**：[server/core/security/file-proxy.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/file-proxy.mjs#L11-L12)、[server/core/security/file-proxy.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/file-proxy.mjs#L101-L106)、[server/core/security/grant-manager.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/grant-manager.mjs#L566-L624)
- **触发条件**：工作区设为作战室根目录且授予某 Agent `L2` 根目录写权限时；或本机文件 `config/permissions.json` 被篡改后重启服务。
- **现状风险**：
  1. `REDLINE_PATH_RE` 未拦截 `config/permissions.json`、`tunnel-config.json`、`custom-agents.json`、`agent-profiles.json`、`room-profiles.json`、`workspace-config.json`。
  2. `protectedSecurityCoreDir` 仅覆盖 `server/core/security/`，未覆盖 `server/core/control-auth.mjs`、`server/core/orchestrator.mjs`、`server/routes/auth.mjs`、`server/web-bridge.mjs`（Agent 可改写入口鉴权逻辑）。
  3. `grant-manager.mjs` 启动恢复 `config/permissions.json` 中 `task_bound` 票据时未做 HMAC 校验。
- **最小改动建议**：扩充 `REDLINE_PATH_RE` 与受保护文件列表覆盖鉴权/编排/配置入口；持久化票据增加基于本机密钥的 HMAC-SHA256 签名，验签失败直接作废。

#### F-22【中】斜杠命令 `/grant` 存在 `ReferenceError` 崩溃且绕过隔离锁
- **位置**：[server/web-bridge.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs#L768-L781)
- **触发条件**：用户在聊天框直接输入 `/grant hakimi L1` 或 `/grant codex L2`。
- **现状风险**：第 774 行引用了作用域内不存在的变量 `workspaceRoot`（应为 `getWorkspaceRoot()`），触发 `ReferenceError`；同时该分支未像 `routes/auth.mjs:89` 那样校验 `osIsolationVerified === false` 和 `file_proxy` 的 `L3` 上限。
- **最小改动建议**：将 `/grant` 分支收敛到与 `POST /api/grant` 相同的共用函数，统一使用 `getWorkspaceRoot()` 与全套安全检查。

#### F-23【中】`control-auth.mjs` 代理头清单不一致 + `command-proxy.mjs` 提前消费审批单与 stdout 无上限
- **位置**：[server/core/control-auth.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/control-auth.mjs#L13-L19)、[server/core/security/command-proxy.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/command-proxy.mjs#L110-L150)、[server/core/security/command-proxy.mjs](file:///D:/Antigravity/多Agent共享作战室_261130/server/core/security/command-proxy.mjs#L178-L228)
- **触发条件**：请求携带 `cf-ray` / `cdn-loop` / `forwarded` 代理头访问 `/api/adapter/*`；或 L3 命令在启动前已 `abort`；或子进程持续打印数百 MB stdout/stderr。
- **现状风险**：
  1. `control-auth.mjs` 的 `PROXY_HEADERS` 缺失 `cf-ray`、`cdn-loop`、`forwarded`、`x-forwarded-port`（与 `web-bridge.mjs:295-304` 不一致）。
  2. `command-proxy.mjs` 在第 110 行就消费了 `once` 审批单，若第 145 行发现 `abortSignal.aborted` 或 spawn 失败，审批凭证被白白作废。
  3. `outChunks` / `errChunks` 无上限累积直到进程结束才 `.slice(0, 8000)`，极端输出可导致主进程 OOM。
- **最小改动建议**：提取并共用同一份 `PROXY_HEADERS`；将 `abortSignal?.aborted` 前置到消费审批单之前；stdout/stderr 采集时实施流式字节上限截断（如 1MB）。

---

## 三、修复优先级路线图（建议）

1. **P0（立即处理）**：F-19（补齐 `POST /api/settings` 鉴权与收紧回环免令牌）、F-07 & F-08（配置中心原子写 + 损坏拒绝覆盖 + `remote-auth.json` Fail-Closed）、F-03（修正 `filePath`/`snapshotRoot`/`stateMachine`/`configPath` 参数错配）、F-22（修复 `/grant` `ReferenceError`）。
2. **P1（本周加固）**：F-20 & F-21（收紧 `maxGrantLevel` 即时撤权与扩充写保护红线）、F-01 & F-02（停服与过期强杀活跃子进程）、F-11（`/api/adapter/read` 按 `topic` 隔离私聊）、F-14（保留 Codex `errorCode` 并计入熔断）、F-15（修复 `runCrossReview` 边界与 `/stop` 接入）。
3. **P2（持续维护）**：F-04/F-05/F-06、F-09/F-10、F-12/F-13、F-16/F-17/F-18、F-23。

---

## 四、关联交付物

- 异常场景 Mock 回归测试套件：[mock_tests/README.md](file:///D:/Antigravity/多Agent共享作战室_261130/作战室体检与测试_20261221/mock_tests/README.md)
- 系统架构与时序图：[architecture.md](file:///D:/Antigravity/多Agent共享作战室_261130/作战室体检与测试_20261221/architecture.md)
- 运维排障与回归手册：[runbook.md](file:///D:/Antigravity/多Agent共享作战室_261130/作战室体检与测试_20261221/runbook.md)
- 只读环境自检脚本：[preflight_check.ps1](file:///D:/Antigravity/多Agent共享作战室_261130/作战室体检与测试_20261221/preflight_check.ps1)
