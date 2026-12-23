---
name: warroom-security-guard
description: 固化人机工作室 L0-L3 动态权限分级、红线文件保护、Windows 原子写重试与外部常驻守护进程保护规范。
---

# 作战室安全护栏规范（warroom-security-guard）

## 核心原则

1. **L0–L3 动态权限边界**
   - 默认全员锁定 **L0**（纯文本提案，禁读写磁盘、禁执行命令）。
   - **L1**：仅白名单目录只读（`list` / `read`）；流水线只读票据默认 TTL 30 分钟。
   - **L2**：白名单目录受控写入（含写前快照与回滚）；非原生沙箱验证适配器仅可走 `file_proxy`。
   - **L3**：必须经 `approval-gate` 审批单（SHA-256 动作指纹绑定参数）方可受控执行命令。
   - 票据到期精确返回 `GRANT_EXPIRED`，人工/安全撤销返回 `GRANT_REVOKED`，二者严禁混淆。

2. **红线路径与密钥保护**
   - 严禁读写、打印或提交：`.env*`、`.ssh`、`.aws`、`.git/config`、`data/secrets.local.json`、`data/remote-auth.json`、`data/tunnel-config.json`、`data/escape-hatch.json`、`config/permissions.json`、`*.db*`、`*.key`/`*.pem`/`*.pfx`/`*.p12`。
   - 严禁通过符号链接、NTFS 目录联接（Junction）或 `../` 逃逸工作区白名单。
   - 严禁篡改受保护核心安全文件（`server/core/security/`、`control-auth.mjs`、`command-parser.mjs`、`orchestrator.mjs`、`routes/auth.mjs`、`routes/escape-hatch.mjs`、`services/escape-hatch.mjs`、`adapters/failover-adapter.mjs`、`web-bridge.mjs`）。

3. **Windows 原子写与 SQLite 并发加固**
   - 配置文件与 JSON 状态落盘一律复用 `server/core/io-lock.mjs` 的 `writeJsonAtomicSync` / `writeTextAtomicSync`（唯一 `.tmp` 文件 + 6 次 `EPERM/EBUSY/EACCES` 退避重试 + 失败清理临时文件）。
   - 异步多步读-改-写使用 `withWriteLock` / `createKeyedWriteQueue()` 防止丢失更新。
   - SQLite 开启 `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000; PRAGMA synchronous = NORMAL;`，高频写复用 `runWithSqliteBusyRetry`。

4. **常驻守护进程保护**
   - 重启服务仅针对 `server/web-bridge.mjs`（优先走 `POST http://127.0.0.1:18960/api/restart`）。
   - **严禁误杀**外部常驻进程 `scripts/hakimi-watch.mjs` 与 `server/mcp-server.mjs`。
