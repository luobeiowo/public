# Milestone 4C 点名路由与哈基米在线接入修复报告

> **生成日期**：2026-12-07  
> **工作区**：`d:\Antigravity\多Agent共享作战室_261130\`  
> **服务地址**：`http://127.0.0.1:18960/`

---

## 一、定位到的根因与修复措施

1. **`@hakimi` 点名却把 Codex 与大肥鱼全唤醒了**：
   - **原因**：`autonomous` 模式下未对“精确点名单个成员”做前置分流，导致 `@hakimi 你呢` 依然把所有在线成员放进候选队列；Codex 看到自己被唤醒，只好硬着头皮又起了个新名。
   - **修复**：`server/core/orchestrator.mjs` 的 `runAutonomousTurn()` 在检测到明确单个 `@mention`（且非 `@all` 广播）时，直接转交 `runMentionTurn()`，**只唤醒被点名成员**，其余成员静默不插嘴。

2. **闲聊场景重复多轮、出现第 2 轮无意义 `PASS` 耗时**：
   - **原因**：`runAutonomousTurn()` 对所有场景默认跑 3 轮，日常闲聊第 1 轮说完后第 2 轮又得等 Codex 跑 20 秒吐出一个 `PASS`。
   - **修复**：闲聊场景（`scene === 'chat'`）未显式传 `maxRounds` 时默认 **1 轮直接收敛**；技术讨论/评审（`scene === 'work'`）保留最多 3 轮动态接龙。

3. **历史旧 `PASS` 灰条与误报红框堆在消息流底部**：
   - **修复**：`web/dashboard.html` 仅渲染**最新一条 `boss` 消息之后**的 `PASS` 静默折叠条；并已清理历史残留的 1 条 `unverified_outputs` 误报记录。

4. **哈基米（Antigravity 主脑）一直“叫不醒”**：
   - **原因**：① 之前 `autonomous` 跳过离线的 Pull 节点；② `runMentionTurn()` 在 Pull 离线时未做快速提示；③ Antigravity 需要在线值守脚本保持长轮询心跳才算在线。
   - **修复**：
     - `runMentionTurn()` 在调用 Pull 节点前先做离线检测，若未开启值守则秒级给出清晰提示（不再干等 120s 或产生红框）；
     - 新增合规轻量值守脚本 `scripts/hakimi-watch.mjs`（通过 `data/runtime/mcp-hakimi.key` 鉴权 + 心跳保活 + 接单后 `/api/adapter/session/handoff` 平滑交接 `L0` 任务并触发 Antigravity 唤醒）。

---

## 二、验证结果

- **语法检查**：`orchestrator.mjs`、`antigravity-adapter.mjs`、`web-bridge.mjs`、`scripts/hakimi-watch.mjs` 全部通过（exit 0）。
- **全量测试**：`node --test` **31/31 全部通过（0 fail，耗时 2712.30ms）**；`node server/mcp-server.mjs --self-test` 输出 `SELF_TEST_OK`。
- **现网重启**：`127.0.0.1:18960` 已重启，`unverified: 0`。
