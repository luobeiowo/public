# Security Policy / 安全政策

Human-AI Studio is designed as a **local-first, defense-in-depth** multi-agent orchestration studio. Because AI agents can request workspace reads, writes, or command execution, every adapter and endpoint enforces strict permission boundaries by default.

人机工作室采用 **本地优先、纵深防御** 的安全架构，默认对所有模型与接口执行最小权限锁定。

---

## Supported Security Model / 支持的安全模型

1. **L0–L3 Dynamic Privilege Tiers（L0–L3 动态权限分级）**
   - **L0 (Default)**：纯文本提案模式（Proposal-only）。无文件读写权，无命令执行权。
   - **L1**：受控白名单只读访问（经 `FileProxy` 代理读盘，带默认 TTL 与 `GRANT_EXPIRED` / `GRANT_REVOKED` 状态区分）。
   - **L2**：受控白名单写入/编辑，每次改动前自动在 `memory/snapshots/<task_id>/` 生成写前快照支持回滚。
   - **L3**：受控命令执行，必须通过 `ApprovalGate` 的 SHA-256 参数指纹绑定的**人类显式审批卡片**后方可由 `CommandProxy` 在白名单目录与最小环境下执行，并支持超时/急停进程树回收。
2. **`FileProxy` Path & Symlink Guards（路径红线与符号链接防护）**
   - 基于 `fs.realpathSync` 校验工作区边界，阻断 `../` 穿越、符号链接（含悬空 symlink）及 Windows NTFS 目录联接（Junction）逃逸。
   - 内置全局敏感路径黑名单（`.env*`、`.ssh`、`.aws`、`.git/`、`data/`、`logs/`、`memory/private/`、`secrets*.json`、`remote-auth.json`、`tunnel-config.json`、`escape-hatch.json`、`roster.json`、`*.db`、`*.key`、`*.pem` 等）及受保护安全内核文件写保护。
3. **Offline `demo` Driver Hard-Lock（离线 Demo 驱动硬锁 `L0`）**
   - `server/adapters/demo-adapter.mjs` 与 `roster-service.mjs` 双重强制锁定 `maxGrantLevel: "L0"`（`nativeExec: false`, `fileProxy: false`），零外部网络请求、零子进程、零磁盘改动。
4. **Control Plane Separation & Local Loopback Enforcement（控制面鉴权隔离）**
   - 人类控制台鉴权与 MCP/Agent 会话令牌严格分离（MCP 会话携带 `X-Warroom-Session` 访问人类控制端点一律拦截）。
   - `generic-cli` 驱动仅允许本机回环控制台创建或修改，远端请求将被拒绝（`LOCAL_LOOPBACK_REQUIRED`）。
5. **Strict Secret Isolation（密钥隔离原则）**
   - API Key 与凭据仅保存在已被 `.gitignore` 忽略的 `data/secrets.local.json`（POSIX 环境由 `npm run init` 自动设为 `0o600`）。
   - `data/escape-hatch.json` 与 `data/roster.json` 主动拦截并拒绝写入任何密钥字段（`apiKey`、`token`、`secret`、`password` 等）。
   - 前端密钥输入框仅作密码框写入，绝不缓存至 `localStorage` 或明文回显。

---

## Reporting a Vulnerability / 漏洞报告指引

If you discover a security vulnerability, permission bypass, secret leak, or path traversal issue:

1. **Do NOT open a public GitHub Issue** with exploit details, real API keys, session tokens, or personal absolute file paths.
2. Report privately via **GitHub Security Advisories** (**Security → Advisories → Report a vulnerability** on the repository page).
3. Include in your private report:
   - Affected component/file and version/commit
   - Minimal reproduction steps (using **redacted** or synthetic dummy values only)
   - Expected security boundary vs. observed behavior
   - Operating system and Node.js version

**请勿**在公开 Issue 或 PR 中粘贴任何真实 API Key、Token、Cookie、日志原文或本机个人绝对路径。请统一通过仓库的 **GitHub Security Advisories** 私下提交报告。

---

## Scope & Out-of-Scope / 范围说明

- **In scope**: L0–L3 grant bypass, `FileProxy` / `CommandProxy` escape, `ApprovalGate` digest tampering, control-plane auth bypass, secret leakage via API/UI/logs, `oss-preflight.mjs` detection bypass.
- **Out of scope**: Upstream model provider outages or quota limits, or misconfiguration caused by manually exposing the local loopback server directly to the public internet without authentication.
