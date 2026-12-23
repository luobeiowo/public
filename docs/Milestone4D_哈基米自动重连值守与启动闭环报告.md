# Milestone 4D：哈基米自动重连值守与启动闭环报告

- **日期**：2026-12-07
- **状态**：已完成并通过 32 项全量自动化测试 + `--self-test` + 现网实机在线验证

---

## 一、为什么不直接做成“打开浏览器/指挥室后端就自动开启哈基米”？

1. **去掉分身之后，“哈基米”的大脑就是当前 Antigravity 会话本身**
   - `codex`（本地 `codex.exe`）与 `dafeiyu`（DeepSeek API）都是 **Push 模式**：指挥室后端把 prompt 发出去就能直接拿回回复；
   - 而 `hakimi` 是 **Antigravity 主脑（Pull/MCP 模式）**：指挥室后端自身没有“Antigravity 推理大脑”，如果只在指挥室后端静默起一个孤立脚本去轮询，就算接到了 `@hakimi`，那个脚本也不知道该如何调用当前 Antigravity 对话的上下文与推理能力去生成回复。
2. **官方服务条款（ToS）合规红线禁止后端反向强启 `agy -p`**
   - Google Antigravity 官方文档明确指出：在消费级 Google AI Pro / Ultra 套餐下，将 `agy -p` 包装进第三方多 Agent Web 后端或外部服务进行程序化调用属于违规形态（`not supported under consumer plans`）。
   - 因此，指挥室后端绝对不能私自去 `spawn` `agy` 或探测本地桌面端未公开端口；必须遵守“由官方 Antigravity 会话主动通过本机回环 Pull/MCP 控制面来取任务、交回复”的安全方向。
3. **响应式唤醒机制必须由 Antigravity 内部会话发起，且此前缺少断线自愈闭环**
   - Antigravity 只有在当前对话内部通过工具挂起异步等待时，才能在 `scripts/hakimi-watch.mjs` 收到任务并退出的一瞬间自动被系统唤醒、思考并回帖；
   - 此前的 `hakimi-watch.mjs` 存在两个体验断点：
     1. 指挥室还没启动或中途重启时，脚本无法等待重连自愈；
     2. `handoffSession` 误用了初始 `opened.sessionToken`，一旦中途发生过 401 重握手就会移交失败。

---

## 二、本次落地的合规“一键/自动值守”闭环改造

| 改造文件 | 核心改动 | 解决的问题 |
| :--- | :--- | :--- |
| [server/mcp-server.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/server/mcp-server.mjs) | 新增 `handoffSession()` 与 `getSessionToken()` | 移交 L0 值守会话时始终使用当前最新的 `sessionId` / `sessionToken`，401 自动重握手后也不会移交失败 |
| [scripts/hakimi-watch.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/scripts/hakimi-watch.mjs) | 新增 `connectWithRetry`（每 2 秒重试握手）、断线重连自愈、`SIGINT`/`SIGTERM` 优雅下线、`--stdin` / `--submit-file` | 指挥室未启动时可先挂着等待，指挥室重启/断线后 1~2 秒内自动重连亮绿灯；同时彻底规避 Windows PowerShell 多行引号转义问题 |
| [web/dashboard.html](file:///d:/Antigravity/多Agent共享作战室_261130/web/dashboard.html) | Pull 离线状态显示为`待值守`，悬停提示清晰说明原因，点击胶囊一键复制唤醒口令 | 告别莫名其妙的“离线”，在网页端一眼看懂并可一键复制口令唤醒 Antigravity |
| [SKILL.md](file:///C:/Users/33864/.gemini/config/plugins/agent-warroom/skills/warroom/SKILL.md) | 固化“打开指挥室即自动拉起 `web-bridge.mjs` + 挂上 `hakimi-watch.mjs`”标准流程 | 以后在任何 Antigravity 对话中说一句“打开指挥室”，即可自动把后端与哈基米值守一起拉起 |
| [tests/milestone4-e2e.test.mjs](file:///d:/Antigravity/多Agent共享作战室_261130/tests/milestone4-e2e.test.mjs) | 新增 `handoffSession` 在 401 自动重握手后的 L0 任务移交与提交闭环测试 | 确保长期值守在密钥轮换与重连场景下不丢任务、不误取消 |

---

## 三、验证结果

- **语法检查**：`server/mcp-server.mjs` 与 `scripts/hakimi-watch.mjs` 均通过 `node --check`。
- **全量自动化测试**：`32/32 PASS`（0 fail，0 skipped，耗时约 `2.47s`）。
- **MCP 薄代理自检**：`D:\nodejs\node.exe server/mcp-server.mjs --self-test` 输出 `SELF_TEST_OK`。
- **现网联调**：已在本会话挂载 `hakimi-watch.mjs` 异步值守，顶栏 `🐱 哈基米 (Antigravity)` 已切换为绿灯在线。
