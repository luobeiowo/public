# Milestone 4E：任务看板接入内核与自动派活修复报告

- **日期**：2026-12-07
- **状态**：已完成、33/33 自动化测试全绿、`SELF_TEST_OK`、现网服务重启并验证 `hakimi` 自动重连在线

---

## 一、问题根因（为何“派活都看不到”）

1. **旧任务端点未接入新内核**：`POST /api/task/create` 在 Milestone 4 切流时仍只写入旧 SQLite `messages` 表，未同步写入 v1.1 内核 `memory/shared/chat-history.json`。
2. **通知模板丢失需求正文**：[server/tools.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/tools.mjs) 生成的新建任务通知仅包含标题、优先级与目录，未附带 `task.description`。
3. **发布任务不自动唤醒调度器**：`POST /api/task/create` 建完任务仅刷新前端，未触发 `RoomOrchestrator`。
4. **三大适配器上下文未注入任务看板**：`orchestrator.mjs` 仅传递白板、近期消息与私有记忆，未将 SQLite `tasks` 表中的未完成任务单传给 `codex` / `dafeiyu` / `hakimi`。

---

## 二、本次修复内容

| 模块 | 修复内容 |
| :--- | :--- |
| [server/tools.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/tools.mjs) | `warroom_task_create` 通知正文附带完整需求详情 `description`（最多 1200 字） |
| [server/core/orchestrator.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/core/orchestrator.mjs) | 扩充 `classifyScene` 任务/改造关键词至 `'work'`；新增 `getActiveTasks` 回调并注入 `context.activeTasks` |
| [server/adapters/codex-adapter.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/adapters/codex-adapter.mjs) | 在提示词中注入 `【当前活跃任务看板】`（最多 6 条，含状态、优先级、指派/互评人与需求正文） |
| [server/adapters/deepseek-adapter.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/adapters/deepseek-adapter.mjs) | 在 `userParts` 中注入同等格式的 `【当前活跃任务看板】` |
| [server/adapters/antigravity-adapter.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/adapters/antigravity-adapter.mjs) | Pull 下发负载新增 `active_tasks` 字段 |
| [server/web-bridge.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/web-bridge.mjs) | 注入 `getActiveTasks` 回调；抽取 `triggerBossOrchestration`；`/api/task/create` 自动写入 `chatHistory` 并按指派人（`mention`）或公共池（`autonomous`）自动派活；`/api/task/update` 同步任务进度到 `chatHistory` |
| [tests/milestone4-e2e.test.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/tests/milestone4-e2e.test.mjs) | 新增端到端测试验证 `/api/task/create` 正文携带、自动派活、Push/Pull 均收到活跃任务看板 |

---

## 三、验证结果

- **语法检查**：6 个修改文件均通过 `node --check`。
- **全量自动化测试**：**33/33 PASS**（0 fail，0 skipped，耗时约 `2.54s`）。
- **MCP 自检**：`node server/mcp-server.mjs --self-test` 输出 **`SELF_TEST_OK`**。
- **现网重启实测**：重启 `web-bridge.mjs` 后，专用值守对话中的 `hakimi-watch.mjs` 自动重连恢复在线，`/api/state` 保持全员绿灯与任务 `#3【完善指挥室】` 完好。
