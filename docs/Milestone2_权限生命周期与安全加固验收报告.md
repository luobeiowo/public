# Milestone 2 权限生命周期与安全加固验收报告

> **生成日期**：2026-12-07  
> **依据蓝图**：《多 Agent 指挥室内核架构设计方案（v1.1 工程定稿）》  
> **工作区**：`d:\Antigravity\多Agent共享作战室_261130\`  
> **重构策略**：平行搭建 `server/core/`（现网 `server/web-bridge.mjs`、旧逻辑与 `web/dashboard.html` 本轮**零改动**）

---

## 一、新增文件清单

| 文件路径 | 行数 | 核心职责与实现要点 |
| :--- | :---: | :--- |
| `server/core/audit-log.mjs` | 136 | 脱敏审计账本 `logs/audit.jsonl`：`redactSensitiveData()` 自动遮蔽敏感键名（`apiKey`、`token`、`secret`、`password`、`authorization`、`cookie` 等）与内联凭据模式（`sk-`、`AIza`、`Bearer`、`ghp_`、`AKIA`、`*_KEY=`）并截断超长文本；写入异常时标记 `degraded: true` 并触发告警回调 `onWriteError`。 |
| `server/core/security/grant-manager.mjs` | 445 | 中心化动态权限表 `config/permissions.json`（默认全员锁定 `L0`）：签发 128-bit 密码学随机 `grant_id`（严格绑定 `agent_id`、`task_id`、权限等级 `L0~L3`、规范化路径白名单、单次/限时 `expires_at`）；支持定时自动过期回收；`/revoke` 与 `/stop` 时立即作废关联审批单并联动 `killProcessTree` 强杀活跃子进程树，若未确认终止则由 `stateMachine` 进入 `terminate_pending` 并锁定该成员新授权。 |
| `server/core/security/approval-gate.mjs` | 385 | 高危动作挂起审批门：生成绑定动作 SHA-256 指纹（`grantId`、`agentId`、`actionType`、`targetPath`、`command`、`args`、`cwd`、`contentSha256`）的审批卡片；支持【单次放行】【限时放行】【拒绝并附理由】；任何参数篡改立即返回 `APPROVAL_DIGEST_MISMATCH`，单次审批消费后禁止重放，撤权/急停/超时即时唤醒挂起任务。 |
| `server/core/security/file-proxy.mjs` | 330 | 受控文件代理：基于 `realpathSync` 校验白名单路径，逐级 `lstatSync` **拦截符号链接与 Windows NTFS 目录联接（Junction）逃逸**，硬编码拦截 `../` 及 `.env*`、`.ssh`、`.aws`、`.git/config`、`secrets.local.json`、`remote-auth.json`、`auth.json`、`*.db*`、`memory/private/` 等全局红线；支持 `L1` 只读、`L2` 受控写及 `memory/snapshots/<task_id>/` 写前备份快照与 `rollbackTask()` 回滚。 |
| `server/core/security/command-proxy.mjs` | 229 | 受控 `L3` 命令代理：校验 `L3` 授权 + 工作目录白名单 + `approvalGate.verifyAndConsumeApproval()` 指纹匹配；使用 `sanitizeSubprocessEnv()` 最小环境白名单与 `shell: false` 启动子进程，注册活跃 PID 至 `grantManager` 并支持超时/急停 `killProcessTree` 强杀与审计落盘。 |
| `server/core/command-parser.mjs` | 172 | 人类指挥官快捷指令解析器：支持 `/grant`、`/revoke`、`/approve`、`/reject`、`/review`、`/stop`，**硬性校验 `actorType === 'human' && authenticated === true`**，直接拒绝一切模型生成文本或未认证来源（`UNAUTHORIZED_COMMAND_SOURCE`）。 |
| `tests/core-security.test.mjs` | 446 | 零依赖 `node --test` 安全验收套件，完整覆盖安全验收用例 1、2、4、6。 |

---

## 二、安全验收用例实测矩阵

| 验收用例 | 测试场景与实测手段 | 实测结果 |
| :--- | :--- | :--- |
| **用例 1：L0 默认隔离** | 未授权默认 `L0` 状态下调用 `fileProxy.readFile`、`fileProxy.writeFile`、`commandProxy.executeCommand`。 | 全部拦截并明确返回 `L0_PERMISSION_DENIED`（未发生静默降级或绕过）。 |
| **用例 2：L1 路径穿越与目录联接防护 + L2 快照回滚** | ① 尝试由 `agent` 签发 `L1`；② `L1` 下尝试写文件；③ 读取 `../outside/secret.txt`、`.env`、`.git/config`、`secrets.local.json`、`memory/private/codex/memory.json`；④ **在 Windows 上真实执行 `cmd /c mklink /J` 创建指向工作区外的 NTFS 目录联接（Junction）**并尝试穿透读取；⑤ `L2` 改写旧文件 + 新建文件后执行 `rollbackTask()`。 | ① 拒绝 `HUMAN_AUTH_REQUIRED`；② 拒绝 `INSUFFICIENT_PERMISSION_LEVEL`；③ 分别拦截 `PATH_OUTSIDE_WORKSPACE` 与 `REDLINE_PATH_BLOCKED`；④ **真实 Junction 逃逸被拦截返回 `SYMLINK_OR_JUNCTION_DENIED`**；⑤ 旧文件恢复原内容、新建文件被删除。 |
| **用例 4：L3 审批参数绑定与 `/revoke` 强杀回执** | ① 审批绑定 `args=['-e','console.log("APPROVED_OK")']` 后篡改参数调用；② 正确参数执行一次后重放同一 `approvalId`；③ **真实拉起父+子 `node.exe` 进程树并挂起待审批卡片，随后执行 `revokeAgent()`**。 | ① 参数篡改拦截 `APPROVAL_DIGEST_MISMATCH`；② 正向执行 `APPROVED_OK` 成功，重放拦截 `APPROVAL_ALREADY_CONSUMED`；③ 待审批卡片状态置为 `cancelled`，**父子进程全部被 `taskkill /T /F` 强杀且 `isPidAlive` 均为 `false`（`allTerminated: true`）**，后续使用旧 `grantId` 返回 `GRANT_REVOKED`。 |
| **用例 6：`/stop` 异常锁定 + 指令源隔离 + 脱敏审计** | ① 模拟强杀失败时执行 `revokeAll()`；② 锁定态再次签发新 `grant`；③ 模型上下文及未认证人类上下文输入 `/grant`、`/stop`；④ 写入含 `sk-`、`AIza`、`Bearer` 密钥的审计日志并测试写盘失败路径。 | ① 强杀失败进入 `terminate_pending` 并锁定该模型权限；② 新授权被拒绝 `AGENT_PERMISSION_LOCKED`；③ 非法指令源全部拒绝 `UNAUTHORIZED_COMMAND_SOURCE`；④ 审计文件无明文密钥（全量替换为 `[REDACTED]`），写盘失败准确触发 `degraded: true` 与 `onWriteError`。 |

---

## 三、全量命令与测试结果

1. **语法静态检查（`node --check`）**：7 个新增文件 **7/7 通过（exit 0）**。
2. **现网 MCP 回归自检**：`node server/mcp-server.mjs --self-test` 输出 `SELF_TEST_OK`（exit 0）。
3. **全量单元测试**：
   ```powershell
   node --test tests/core-protocol.test.mjs tests/core-memory.test.mjs tests/core-runtime.test.mjs tests/codex-adapter.test.mjs tests/core-security.test.mjs
   ```
   - **结果**：**26/26 全部通过（0 fail / 0 skipped，总耗时 2409.35ms）**。

---

## 四、下一步计划（待确认）
进入 **Milestone 3（双核会师与白板并发）**：
1. 落地 `server/core/control-auth.mjs`（人类控制台令牌与 MCP 客户端会话鉴权严格分离、本机回环校验与防 DNS Rebinding）。
2. 落地 `server/adapters/antigravity-adapter.mjs`（Pull / MCP 桥接：待办队列 + 每任务 `grant_id` / 单次 `nonce` 防重放 + 心跳断线即撤权），并升级 `server/mcp-server.mjs` 为薄鉴权代理。
3. 落地 `server/core/orchestrator.mjs` 的 `@点名`（`mention`）与确定性流水线互审（`cross-review`）模式，跑通安全验收用例 5、8、9，并输出 Milestone 3 验收报告。
