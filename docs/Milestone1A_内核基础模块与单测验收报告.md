# Milestone 1A 内核基础模块与单元测试验收报告

> **生成日期**：2026-12-07  
> **依据蓝图**：《多 Agent 指挥室内核架构设计方案（v1.1 工程定稿）》  
> **工作区**：`d:\Antigravity\多Agent共享作战室_261130\`  
> **重构策略**：平行搭建 `server/core/`（现网 `server/web-bridge.mjs`、旧逻辑与 `web/dashboard.html` 本轮**零改动**）

---

## 一、新增文件清单

### 1. 内核基础模块（`server/core/`）
| 文件路径 | 行数 | 核心职责与实现要点 |
| :--- | :---: | :--- |
| `server/core/protocol.mjs` | 274 | 终端 ANSI 控制符剥离（`stripAnsi`）、尾部 `<room_meta>` 解析与严格 Schema 校验（`parseRoomOutput`）、白板补丁字段白名单校验（`validateBoardPatch`）、原型链注入防护（`hasDangerousKeys`），以及缺失/重复/尾部越界/倒序/非法 JSON/空 `SPEAK` 正文一律 Fail-Closed 标记为 `invalid_output`。 |
| `server/core/memory/blackboard.mjs` | 284 | 公共白板 `memory/shared/blackboard.json` 单写者服务与原子落盘；支持 `base_version` 乐观锁（版本落后不覆盖并写入 `conflict_queue` 待裁决）、幂等键 `idempotencyKey` 去重、模型提案（`pending_proposals`）与人类确认约束（`confirmed_constraints`）严格来源隔离（`HUMAN_AUTH_REQUIRED`）。 |
| `server/core/memory/chat-history.mjs` | 158 | 公共群聊滚动流水账 `memory/shared/chat-history.json`；独立记录 `PASS` 静默折叠条（`pass_events`）与隔离的 `invalid_output`（`unverified_outputs`）；阶段摘要折叠（`foldOlderMessages`）强制保留 `source_message_ids`、已确认约束与未解决风险。 |
| `server/core/memory/private-memory.mjs` | 157 | 模型私有记忆 `memory/private/<agent_id>/memory.json`；按 `agent_id` 严格隔离读写，拦截跨模型越权访问（`CROSS_AGENT_MEMORY_DENIED`）、路径穿越与符号链接；权限快照仅允许 `callerType === 'system'` 更新。 |
| `server/core/state-machine.mjs` | 296 | 8 态调用任务状态机（`queued` / `running` / `waiting_approval` / `completed` / `failed` / `cancelled` / `timed_out` / `terminate_pending`），禁止超时/失败状态伪装为 `completed`，`terminate_pending` 自动锁定权限直到获得 `verifiedTerminated === true` 的强杀回执；内置四重熔断器 `createCircuitBreaker`（轮次 / 调用次数 / 总耗时 / Token / 费用预算 / 全局急停）。 |
| `server/core/process-killer.mjs` | 195 | Windows 进程树强杀器：`listDescendantPids()` 通过 `Win32_Process` 抓取子孙进程快照，`killProcessTree()` 执行 `taskkill.exe /PID <pid> /T /F` 后轮询 `process.kill(pid, 0)` 核验存活，输出标准 `KillReport`（含 `verifiedTerminated`、`survivingPids`、`descendantPids`）；提供并行急停入口 `killAllProcessTrees()`。 |

### 2. 零依赖单元测试套件（`tests/`）
| 文件路径 | 行数 | 覆盖范围 |
| :--- | :---: | :--- |
| `tests/core-protocol.test.mjs` | 113 | ANSI 剥离、合法 `SPEAK`/`PASS`、缺失/重复/尾部越界/倒序 `<room_meta>`、非法 JSON、未知字段、`__proto__` 注入、空 `SPEAK` 正文、模型直写 `confirmed_constraints` 拦截。 |
| `tests/core-memory.test.mjs` | 191 | 白板 `base_version` 并发冲突不覆盖、幂等键重放、人类裁决升格约束、私有记忆跨模型读写拒绝与路径穿越拦截、历史折叠保留来源 ID/约束/未解决风险。 |
| `tests/core-runtime.test.mjs` | 134 | 状态机非法流转拒绝、超时不可伪装 `completed`、`terminate_pending` 权限锁与强杀解锁、四重熔断上限、真实拉起父+子 `node.exe` 进程树并强杀核验、模拟强杀失败返回 `terminate_pending`。 |

---

## 二、实测验证结果

### 1. 语法静态检查（`node --check`）
- **命令**：对上述 6 个 `server/core/` 模块与 3 个 `tests/` 测试文件逐一执行 `node --check`
- **结果**：**9/9 全部通过（exit 0）**

### 2. 现网回归自检（`mcp-server.mjs`）
- **命令**：`node server/mcp-server.mjs --self-test`
- **结果**：输出 `SELF_TEST_OK`（exit 0）

### 3. 零依赖单元测试（`node --test`）
- **命令**：`node --test tests/core-protocol.test.mjs tests/core-memory.test.mjs tests/core-runtime.test.mjs`
- **结果**：**14/14 全部通过（0 fail / 0 cancelled / 0 skipped，总耗时 1755.02ms）**

```text
✔ Blackboard optimistic locking detects concurrent version conflicts without silent overwrite (14.048ms)
✔ Blackboard enforces source isolation between model proposals and human-confirmed constraints (7.2475ms)
✔ PrivateMemory enforces strict per-agent isolation and blocks cross-agent & traversal access (8.7704ms)
✔ ChatHistory separates PASS/invalid_output and preserves constraints & open risks when folding (15.096ms)
✔ stripAnsi removes CSI, OSC, and control chars while keeping newlines and tabs (13.6705ms)
✔ parseRoomOutput parses valid SPEAK output with ANSI noise and board_patch (1.3095ms)
✔ parseRoomOutput parses valid PASS output without requiring body or intent (0.2032ms)
✔ parseRoomOutput fails closed on missing, duplicate, trailing, or malformed <room_meta> (0.2488ms)
✔ parseRoomOutput fails closed on invalid JSON, unknown fields, prototype pollution, and empty SPEAK body (0.8021ms)
✔ validateBoardPatch rejects confirmed_constraints or goal overrides from model (0.1428ms)
✔ TaskStateMachine enforces valid transitions, terminate_pending lock, and never masks timeouts as completed (7.0274ms)
✔ CircuitBreaker enforces round, call, token, budget, and emergency stop limits (0.4105ms)
✔ killProcessTree terminates a real spawned parent + child process tree on Windows and returns KillReport (1506.5416ms)
✔ killProcessTree reports terminate_pending when surviving processes remain (10.7999ms)
ℹ tests 14 | pass 14 | fail 0 | skipped 0
```

---

## 三、下一步计划（待确认）
进入 **Milestone 1B**：
1. 落地 `server/adapters/base-adapter.mjs` 与 `server/adapters/codex-adapter.mjs`（默认 `L0` 纯文本提案模式，最小环境变量白名单 + 空沙箱目录 + `--no-daemon --ignore-user-config --ignore-rules --ephemeral --sandbox read-only` + `--disable` 高危内置工具 + `killProcessTree` 超时强杀）。
2. 在 Windows 本机实测 Codex CLI 的直接访问边界（安全验收用例 3、7），并输出 `docs/Milestone1B_Codex适配器与边界实测报告.md`。
