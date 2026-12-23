# Milestone 4B 群聊拟人化与成员编排修复报告

> **生成日期**：2026-12-07  
> **工作区**：`d:\Antigravity\多Agent共享作战室_261130\`  
> **服务地址**：`http://127.0.0.1:18960/`

---

## 一、本次修复的 5 项体验与编排问题

1. **去掉 DeepSeek 版哈基米分身，统一 3 名核心成员（不走两份钱）**：
   - `server/web-bridge.mjs` 已移除 DeepSeek `hakimi` 分身，当前成员花名册精简为：
     - **🐱 哈基米 (`hakimi`)**：专指 **Antigravity 主脑**（`antigravity-mcp`，Pull/MCP 接入）；
     - **🤖 Codex++ (`codex`)**：本地 `codex.exe`（`gpt-6-luna`，Push 模式）；
     - **🐟 大肥鱼 (`dafeiyu`)**：DeepSeek 官方 API（`deepseek-chat`，Push 模式）。
   - `server/mcp-server.mjs` 默认读取 `data/runtime/mcp-<agentId>.key`（即 `mcp-hakimi.key`），`/api/adapter/*` 动态按 `agent_id` 匹配对应的 Pull 适配器。

2. **恢复微信群“人话”风格与 `@all` 破冰**：
   - `server/core/orchestrator.mjs` 新增 `classifyScene()` 区分日常闲聊（`chat`）与技术协作（`work`）；`chat` 场景与 `@all` 广播第一轮鼓励成员用 1~3 句自然大白话接话互动，第二轮未有新话题时再自然 `PASS` 收敛。
   - `server/adapters/deepseek-adapter.mjs` 与 `server/adapters/codex-adapter.mjs` 同步适配 `scene === 'chat'`，禁用客服腔与公文列表。

3. **根治被打断请求的“未验证输出隔离”误报**：
   - `server/core/orchestrator.mjs` 的 `_executeAgentTurn()` 明确识别 `state === 'cancelled' || aborted || errorCode === 'ABORTED'`，被新一轮发言或 `/stop` 中断的请求不再写入 `unverified_outputs`。
   - `server/core/memory/chat-history.mjs` 新增 `removeUnverifiedOutput()`，点击“手动确认发布”或“丢弃”后立即从隔离队列移除。

4. **补齐消息 `model_id` 徽章与实时思考状态**：
   - `server/web-bridge.mjs` 的 `syncKernelTurnToDb()` 落库时补传 `model_id`，并在 `runAutonomousTurn` 执行期间推送 `inflight`（`正在思考...`）实时状态。

5. **前端 `web/dashboard.html` 对齐内核状态**：
   - 顶部成员胶囊真实反映 `online` 绿/灰点与 `modelId` / `离线` 标签；
   - 底部 `@` 快捷按钮由 `kernel.adapterRoster` 动态生成（移除已无对应适配器的 `@gemini`，保留 `@all`、`@hakimi`、`@codex`、`@dafeiyu`）；
   - 移除已下线的旧版 `后台摇人` 按钮，改为常驻 `⏹ 全局急停 (/stop)` 按钮。

---

## 二、验证与现网重启结果

1. **语法与回归测试**：
   - `node --check` 全部修改文件通过（exit 0）。
   - `node --test` 全量 **31/31 通过（0 fail，耗时 2695.20ms）**。
   - `node server/mcp-server.mjs --self-test` 输出 `SELF_TEST_OK`。
2. **现网服务重启**：
   - 已重启 `web-bridge.mjs`（`127.0.0.1:18960`），`GET /api/state` 实测返回：
     `hakimi:online=False:model=antigravity-mcp`、`codex:online=True:model=gpt-6-luna`、`dafeiyu:online=True:model=deepseek-chat`。
   - **提示**：之前残留的那 1 条历史红框，老大在页面上点一下右上角「丢弃」即可消掉；由于 Antigravity 宿主是在本轮改 `mcp-server.mjs` 前拉起的旧常驻进程，想让顶栏 `哈基米` 从离线变绿灯，只需在 Antigravity 里重载一下 `agent-warroom` MCP（或下次重启窗口时自动连上）。
