# Milestone 4H：熔断器按回合隔离与透明告警修复报告

- **日期**：2026-12-08
- **状态**：已完成、36/36 自动化测试全绿、`SELF_TEST_OK`、现网服务重启并验证全员在线

---

## 一、问题根因（为何突然全员失声且毫无提示）

1. **熔断器跨回合累计撞上限**：`server/web-bridge.mjs` 每次人类发新消息、派活或授权唤醒时，全都复用了同一个永不重置的 `taskId = "default"`；早间多轮群聊累计满 `20 / 20` 次后，`CircuitBreaker` 触发 `CALL_LIMIT_EXCEEDED` 拦截了后续所有请求。
2. **熔断错误被静默吞掉**：`server/core/orchestrator.mjs` 看到 `state === 'cancelled'` 时，把 `CALL_LIMIT_EXCEEDED` / `EMERGENCY_STOP_ACTIVE` 等熔断拦截一律改写成普通人工中止 `ABORTED` 静默吞掉，未推送到前端 `convergenceNotice`。
3. **缺少独立预算键与人工复位入口**：业务/授权绑定的 `taskId` 需要保持 `'default'` 以校验 `grant.task_id`，而熔断预算应按单次人类回合（`budgetId = turn_<epoch>`）独立计量。

---

## 二、本次修复内容

| 模块 | 核心改动 |
| :--- | :--- |
| [server/core/state-machine.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/core/state-machine.mjs) | `createCircuitBreaker` 新增人类专属 `resetAll({ actorType: 'human' })`，支持清空累计计数与解除急停 |
| [server/core/orchestrator.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/core/orchestrator.mjs) | 区分 `BREAKER_ERROR_CODES` 与普通取消，明确透传 `circuitBreakerTripped: true`；`runMentionTurn` 增加前置熔断门禁；新增独立 `budgetId` 参数透传给各适配器 |
| [antigravity-adapter.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/adapters/antigravity-adapter.mjs) / [codex-adapter.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/adapters/codex-adapter.mjs) / [deepseek-adapter.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/adapters/deepseek-adapter.mjs) | 统一使用 `context.budgetId || taskId` 计量熔断预算，保持 `grant.task_id` 严格绑定不变 |
| [server/web-bridge.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs) | 为每次人类唤醒分配独立 `turnBudgetId`（`turn_<epoch>`）；熔断拦截实时写入 `lastConvergenceNotice` 上墙告警；新增受控人类端点 `POST /api/circuit-breaker/reset` |
| [web/dashboard.html](file:///d:/Antigravity/多Agent共享作战室_261130/web/dashboard.html) | 在「🛡️ 授权中心」弹窗内新增「⚡ 熔断与急停状态」与 `🔄 解除急停 / 复位熔断` 按钮，急停激活时计入顶栏角标 |
| [tests/milestone4-e2e.test.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/tests/milestone4-e2e.test.mjs) | 新增 E2E 测试验证 `maxCallsPerTask=2` 下多轮不永久锁死、`/stop` 触发显式熔断提示、`POST /api/circuit-breaker/reset` 鉴权隔离与复位恢复 |

---

## 三、验证结果

- **语法检查**：6 个修改文件均通过 `node --check`。
- **全量自动化测试**：**36/36 PASS**（0 fail，0 skipped，耗时约 `2.85s`）。
- **MCP 自检**：`node server/mcp-server.mjs --self-test` 输出 **`SELF_TEST_OK`**。
- **现网重启实测**：`web-bridge.mjs` 重启后专用值守对话中的 `hakimi-watch.mjs` 自动重连，`/api/state` 熔断计数归零且全员绿灯在线。
