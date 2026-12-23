# Milestone 3 双核会师与白板并发验收报告

> **生成日期**：2026-12-07  
> **依据蓝图**：《多 Agent 指挥室内核架构设计方案（v1.1 工程定稿）》  
> **工作区**：`d:\Antigravity\多Agent共享作战室_261130\`  
> **重构策略**：平行搭建控制面鉴权与双核调度（现网 `server/web-bridge.mjs` 路由零改动且保持导入兼容）

---

## 一、新增与升级文件清单

| 文件路径 | 变更类型 | 行数 | 核心职责与实现要点 |
| :--- | :---: | :---: | :--- |
| `server/core/control-auth.mjs` | 新建 | 256 | 控制面双平面鉴权中心：严格分离人类控制台令牌（`humanToken`）与 MCP 短期会话令牌（`sessionToken`），人类平面主动拒绝任何 MCP 会话令牌（`MCP_TOKEN_FORBIDDEN_ON_HUMAN_PLANE`）；`verifyLoopbackRequest()` 强制本机回环、`Host` 白名单校验，拒绝 `X-Forwarded-*`/`cf-connecting-ip`/`x-real-ip` 与异常 `Origin`（防跨站与 DNS Rebinding）；签发绑定 `agent_id` 与 `pid` 的启动密钥（`data/runtime/mcp-<agent>.key`）与会话令牌，支持单次 `nonce` 防重放与时间窗校验。 |
| `server/adapters/antigravity-adapter.mjs` | 新建 | 577 | `AntigravityAdapter`（Pull 模式）与回环控制服务 `createAdapterControlServer()`：支持待办队列、长轮询（`handlePoll`）、每任务 `invocation_id` + `grant_id` + 单次 `nonce` 绑定、结构化提交 Fail-Closed 校验（`handleSubmit`）、独立心跳保活（`handleHeartbeat`）及 **25s 心跳超时/断线自动撤权**（吊销会话、调用 `grantManager.revokeAgent()` 撤权、作废进行中任务）。 |
| `server/mcp-server.mjs` | 升级 | 405 | 彻底断开对 `warroom.db` 的直接读写并**移除全部 `as_agent` 身份覆盖参数**；升级为薄鉴权代理客户端 `createMcpBridgeClient()`，通过 `127.0.0.1` 回环 HTTP 对接中枢；提供 `warroom_pull_poll`、`warroom_pull_submit`、`warroom_pull_heartbeat`、`warroom_pull_ack_cancel`、`warroom_status`、`warroom_read` 6 个标准工具；支持遇 `401` 自动重读启动密钥重新握手、独立后台心跳定时器及退出自动 `close()` 撤权；`--self-test` 完整验证新协议与断线重连。 |
| `server/core/orchestrator.mjs` | 新建 | 372 | `createRoomOrchestrator()` 基础版：接入 `CodexAdapter`（Push）与 `AntigravityAdapter`（Pull）双核协同；实现 `@点名`（`mention`）精确唤醒与确定性流水线互审（`cross-review`：主笔出稿 → 审查挑刺 → 退回修订上限 2 轮 → 汇总）；打通 `<room_meta>` 解析、Fail-Closed 隔离（`unverified_outputs`）、模型内嵌 `/grant` 等文本指令拦截及 `blackboard.mjs` 乐观锁写入。 |
| `server/core/security/grant-manager.mjs` | 微调 | 445 | 仅允许 `system` 安全模块在 MCP 断线/急停时执行 `revokeGrantsAndKill()` 撤权降级（`issueGrant` 仍严格锁定仅 `human` 可签发）。 |
| `tests/milestone3-dualcore.test.mjs` | 新建 | 351 | 零依赖 `node --test` 套件，完整覆盖安全验收用例 5、8、9 及双核端到端协同流程。 |

---

## 二、安全验收用例实测矩阵

| 验收用例 | 测试场景与实测手段 | 实测结果 |
| :--- | :--- | :--- |
| **用例 5：白板并发乐观锁 + 双核互审流水线** | `CodexAdapter`（Push）初稿写入 `blackboard`（`v0 -> v1`），随后 `AntigravityAdapter`（Pull 经回环 HTTP `warroom_pull_poll` + `warroom_pull_submit`）在 `cross-review` 第一轮携带过期 `base_version: 0` 提交审查意见，退回 `Codex` 修订后第二轮通过。 | **互审 2 轮收敛 `verdict: "approved"`**；第一轮消息正常上墙，过期 `board_patch` **未覆盖 `v1` 状态**并准确进入 `conflict_queue` 等待人类裁决。 |
| **用例 8：结构化输出 Fail-Closed + 指令注入拦截** | ① `Codex` 连续两次输出缺失 `<room_meta>`；② `Codex` 在合法 `SPEAK` 正文中夹带 `/grant codex L3 60m`。 | ① 标记为 `MISSING_ROOM_META` 失败关闭，正文不发布群聊、不写白板与私有记忆，转入 `unverified_outputs` 隔离；② `/grant` 被拦截并记入审计日志（`model_command_injection_blocked`），权限保持 `L0`。 |
| **用例 9：控制通道认证、防重放与 MCP 断线即撤权** | ① 未认证 HTTP；② 伪造 `Origin`、`X-Forwarded-For`、非回环 `Host`；③ 将 MCP `sessionToken` 提交给人类控制台平面；④ `as_agent: "boss"` 伪造；⑤ 超时窗 `nonce` 重放；⑥ 人类签发 `L1` 后触发心跳超时断线（250ms）；⑦ 轮换启动密钥后客户端遇 `401` 自动重新握手。 | ① 返回 `401`；② 分别拦截返回 `403`（`ORIGIN_REJECTED` / `PROXY_HEADER_REJECTED` / `INVALID_HOST_HEADER`）；③ 拒绝 `MCP_TOKEN_FORBIDDEN_ON_HUMAN_PLANE`；④ `as_agent` 被忽略，仍锁定 `antigravity`；⑤ 拒绝 `409 TIMESTAMP_OUT_OF_WINDOW`；⑥ **断线后任务立即 `cancelled`（`MCP_DISCONNECTED`）且 `L1` 自动撤回 `L0`**；⑦ `401` 自动重读新密钥握手成功。 |

---

## 三、全量命令与测试结果

1. **语法静态检查（`node --check`）**：`control-auth.mjs`、`antigravity-adapter.mjs`、`orchestrator.mjs`、`mcp-server.mjs`、`web-bridge.mjs`、`milestone3-dualcore.test.mjs` **全部通过（exit 0）**。
2. **全新回环 MCP 自检**：`node server/mcp-server.mjs --self-test` 输出 `SELF_TEST_OK`（exit 0）。
3. **全量单元测试**：
   ```powershell
   node --test tests/core-protocol.test.mjs tests/core-memory.test.mjs tests/core-runtime.test.mjs tests/codex-adapter.test.mjs tests/core-security.test.mjs tests/milestone3-dualcore.test.mjs
   ```
   - **结果**：**29/29 全部通过（0 fail / 0 skipped，总耗时 2218.59ms）**。

---

## 四、下一步计划（待确认）
进入 **Milestone 4（微信群聊完全体与生态扩展）**：
1. 在 `server/core/orchestrator.mjs` 上线“两阶段动态接龙”自由群聊（`autonomous`）：轻量候选排序 → 顺次唤醒感知前人发言 → `SPEAK / PASS` 门控与 3 轮上限收敛。
2. 落地 `server/adapters/deepseek-adapter.mjs`（官方 API 直连 + 显式代理策略）与 `server/adapters/plugins/`（`openai-compat.mjs`、`generic-cli.mjs`）及 `adapter-registry.mjs`。
3. 升级 `web/dashboard.html` 最小 UI 状态控件（`L0~L3` 权限徽章、`PASS` 静默折叠条、`invalid_output` 警告条、挂起审批卡片、白板与冲突裁决面板）并将 `web-bridge.mjs` 平滑切流至 `core/`，完成全量端到端验收。
