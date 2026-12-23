# 人机工作室（多 Agent 共享作战室）

> 🌐 **[English README](./README.en.md)** | 开源许可证：[MIT](./LICENSE) | 发布前体检：[docs/github-release-checklist.md](./docs/github-release-checklist.md)

基于零外部依赖 Node.js（ESM + 原生 `node:sqlite` WAL）与 React 19 / TypeScript / Tailwind CSS v4 / Vite 8 构建的本地优先多 Agent 共享协作与编排控制台。

- **默认监听地址**：`http://0.0.0.0:18960`（本机推荐访问 `http://127.0.0.1:18960`，旧版回退 `/legacy`）
- **核心能力**：多 Agent 群聊接龙（含纯讨论防复读与单人独角戏收敛）/ 点名路由 / 交叉互审、三层记忆（公共白板、滚动聊天窗口、按模型隔离私有记忆）、L0–L3 动态权限与 `FileProxy` / `CommandProxy` 安全内核、**防掉线逃生舱（Failover Escape-Hatch）**、`/r` 无损送审导出、跨工具 `SKILL.md` 目录包与 SSE 实时推送
- **默认运行时成员**：默认挂载 `hakimi`（经 `FailoverAdapter` 包装：主 `antigravity` Pull/MCP，备 `codex` → `deepseek` → `openai-compat`）、`codex`（Codex CLI Push）、`dafeiyu`（DeepSeek API Push，需配置密钥）以及 `custom-agents.json` 中启用的自定义插件；Gemini 目前主要保留在 `server/config/index.mjs` 与历史 `server/tools.mjs` 的配置及桌面桥接元数据中，未在 `web-bridge.mjs` 默认挂载独立 Adapter

---

## 一、目录结构说明

```text
多Agent共享作战室_261130/
├── 人机工作室.lnk                 # 推荐入口：无黑框独立 App 窗口快捷方式
├── server/                        # 后端统一服务托管与内核
│   ├── web-bridge.mjs             # HTTP/SSE 主入口、静态托管、鉴权与编排桥接（约 1,574 行）
│   ├── tools.mjs                  # MCP 工具定义、SQLite 操作、无头 CLI 调度与 Prompt 构造（约 1,348 行）
│   ├── db.mjs                     # SQLite WAL 连接、表结构与消息/任务归一化
│   ├── mcp-server.mjs             # MCP Server 入口
│   ├── agent-tools.mjs            # 任务产物目录与辅助工具
│   ├── config/                    # 统一配置中心与热重载（index.mjs）
│   ├── routes/                    # 业务路由（chat/auth/tasks/blackboard/settings/agents/uploads/adapter）
│   ├── core/                      # 编排器、协议校验、状态机/熔断器、安全内核、三层记忆、进程与隧道托管
│   ├── adapters/                  # Antigravity / Codex / DeepSeek 及 plugins/（generic-cli / openai-compat）
│   └── services/                  # 会话整理等服务（session-summary.mjs）
├── web-next/                      # ★ 当前主力前端（React 19 + TypeScript + Tailwind v4 + Vite 8）
│   ├── src/                       # 组件、hooks/useWarroomStream.ts、lib/api.ts、types/
│   └── dist/                      # 生产构建产物（由 web-bridge.mjs 在 / 与 /index.html 默认托管）
├── web/                           # 旧版应急回退前端
│   └── dashboard.html             # 历史单文件控制台（通过 /legacy 访问）
├── scripts/                       # 启动与值守脚本（hakimi-watch.mjs、launch-dashboard.mjs、setup-agents.mjs 等）
├── config/                        # 权限快照等配置文件（permissions.json，已加入 .gitignore）
├── data/                          # 本地 SQLite 数据库、密钥与运行态（已加入 .gitignore，严禁外泄）
├── memory/                        # 三层记忆持久化与写前快照（已加入 .gitignore）
├── logs/                          # 审计日志与服务日志（已加入 .gitignore）
├── output/                        # 会话整理等导出产物
├── tests/                         # Node.js 原生单元/集成测试（*.test.mjs）
├── docs/                          # 历史设计与里程碑验收报告
├── assets/                        # 图标资源（warroom.ico）
└── 作战室体检与测试_20261221/     # 架构文档、运维手册、审计报告、预检脚本与 Mock 回归套件
```

### 前端目录角色区分（`web-next/` vs `web/`）

| 目录 | 角色定位 | 访问与托管方式 |
| :--- | :--- | :--- |
| **`web-next/`** | **当前主力前端** | 基于 React 19 + TypeScript + Tailwind CSS v4 + Vite 8 的现代响应式控制台；构建产物 `web-next/dist/` 由 `server/web-bridge.mjs` 在 `/` 与 `/index.html` 默认托管。 |
| **`web/`** | **旧版应急回退前端** | 仅保留历史单文件控制台 `web/dashboard.html`，用于通过 `/legacy` 显式回退；仅在 `web-next/dist/index.html` 缺失或损坏时作为 `/` 的自动兜底页面。 |

---

## 二、快速启动与验证步骤

1. **只读环境自检**（不会改动任何系统或配置）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "D:\Antigravity\多Agent共享作战室_261130\作战室体检与测试_20261221\preflight_check.ps1"
   ```
2. **启动后台服务与控制台**：
   - **方式 A（推荐，无黑框独立 App 窗口）**：双击根目录下的 `人机工作室.lnk`。
   - **方式 B（终端直启排查日志）**：
     ```powershell
     Set-Location "D:\Antigravity\多Agent共享作战室_261130"
     D:\nodejs\node.exe server\web-bridge.mjs
     ```
3. **验证服务健康**：
   ```powershell
   Invoke-WebRequest -UseBasicParsing http://127.0.0.1:18960/ -TimeoutSec 5 | Select-Object StatusCode
   ```
4. **修改主力前端后的构建校验**：
   ```powershell
   Set-Location "D:\Antigravity\多Agent共享作战室_261130\web-next"
   npm run lint && npm run build
   ```
5. **运行基线回归测试**：
   ```powershell
   # Node.js 测试套件
   Set-Location "D:\Antigravity\多Agent共享作战室_261130"
   D:\nodejs\node.exe --test tests/*.test.mjs

   # 异常场景 Mock 回归套件
   Set-Location "D:\Antigravity\多Agent共享作战室_261130\作战室体检与测试_20261221"
   python -m unittest discover -s mock_tests -t . -v
   ```

- **配置模板（开源脱敏示例）**：参考 `config/secrets.example.json` 复制到 `data/secrets.local.json`，参考 `config/escape-hatch.example.json` 复制到 `data/escape-hatch.json`（后者严禁写入任何 API Key）。
- **防掉线逃生舱（Failover Escape-Hatch）**：支持 `GET /api/escape-hatch` 查看主备健康状态，支持 `POST /api/escape-hatch` 在 `auto` / `force-fallback` / `pinned:<provider>` 之间热切换（或直接编辑 `data/escape-hatch.json` 自动 mtime 热重载）。详见 [作战室体检与测试_20261221/escape_hatch_runbook.md](作战室体检与测试_20261221/escape_hatch_runbook.md)。
- **跨工具 `SKILL.md` 目录包**：[docs/portable-skills/README.md](docs/portable-skills/README.md) 整理了 `warroom-review-bridge`、`warroom-security-guard`、`warroom-escape-hatch`、`academic-eoh-workflow` 4 个标准技能包，可直接复制到 Codex CLI / Cursor / Claude Code / Gemini / Antigravity。
- **开源发布前自检脚本**：运行 `D:\nodejs\node.exe scripts\oss-preflight.mjs`（或加 `--report-only`）扫描拟公开源码中的敏感凭据与硬编码本机路径。

### 运维与安全红线提醒
- **严禁泄露凭据**：切勿在对话、日志或报告中输出 `data/secrets.local.json`、`data/remote-auth.json`、`data/tunnel-config.json`、`data/runtime/*.key` 的明文内容。
- **保护常驻外部进程**：重启 `web-bridge.mjs` 时不要误杀外部的 `scripts/hakimi-watch.mjs` 与 `server/mcp-server.mjs --agent hakimi`。
- **误改文件回滚**：通过 `FileProxy` L2 写入/修改的文件均自动在 `memory/snapshots/<task_id>/` 保存写前快照 JSON。

---

## 三、后端大文件后续模块化拆分建议

> 以下仅作为后续架构演进规划文档记录，**本次规范化不重构任何业务代码**。

### 1. `server/web-bridge.mjs`（当前约 1,574 行）
当前 `createWarroomServer` 集中了静态资源托管、远端/人类控制面鉴权、SSE 广播、内核依赖装配、斜杠命令与回合编排桥接、服务启停与重启等职责。建议按职责分阶段拆分为：
- `server/http/static-server.mjs`：静态文件解析、路径穿越防护（`hasRawTraversalPattern`、`resolveStaticDistFile`）、MIME 映射、缓存头与 `/legacy` 回退
- `server/http/remote-auth.mjs`：`remote-auth.json` 原子读写、登录限流、`/api/remote/login` 与 `/api/remote/logout`、人类控制面鉴权（`authenticateHumanControl`）
- `server/http/sse-hub.mjs`：SSE 客户端管理、心跳保活、`writeSseFrame` / `broadcastEvent` / `broadcastState` 与 `getFullState` 快照拼装
- `server/core/bootstrap.mjs`：数据库、配置中心、安全内核、三层记忆、适配器注册及自定义成员热同步（`syncCustomAgentRuntime`、`ensureDafeiyuAdapter`）装配工厂
- `server/core/turn-bridge.mjs`：斜杠命令执行（`executeHumanCommand`）、`syncKernelTurnToDb`、`triggerBossOrchestration` 与 `triggerTaskStageHandoff`
- **精简入口**：将 `server/web-bridge.mjs` 收敛为薄入口（目标 `< 250` 行），仅负责组装路由与管理生命周期（`start` / `close` / `restartServer` 与信号退出）。

### 2. `server/tools.mjs`（当前约 1,348 行）
当前同时包含 MCP Tool JSON Schema、SQLite 消息/任务操作、无头 CLI 进程调度与多模型 Prompt 构造逻辑。建议分阶段拆分为：
- `server/tools/schemas.mjs`：纯声明式 `TOOL_DEFINITIONS`
- `server/tools/prompt-builder.mjs`：消息预算裁剪（`selectBudgetedMessages`）及唤醒/多轮/Codex/Gemini 上下文构造（`buildCompactWakeupPrompt`、`buildMultiTurnMessages`、`buildCodexScriptPrompt`、`buildGeminiDesktopContext`）
- `server/tools/runner-exec.mjs`：无头 CLI 调用（`runRunnerCommand`、`executeAgentWakeup`）、流式 JSON 提取器（`createJsonStreamExtractor`）与 runner 日志写入
- `server/tools/handlers/`（如 `messages.mjs`、`tasks.mjs`、`summon.mjs`）：拆解 `handleToolCall` 各工具分支与数据库辅助函数（`touchAgent`、`insertMessage`）
- **兼容导出**：保留 `server/tools.mjs` 作为聚合入口（re-export `TOOL_DEFINITIONS` 与 `handleToolCall`），保证 `web-bridge.mjs` 与 `mcp-server.mjs` 零破坏兼容。

---

## 四、关联文档

- 系统架构与时序图：[作战室体检与测试_20261221/architecture.md](作战室体检与测试_20261221/architecture.md)
- 运维排障与回归手册：[作战室体检与测试_20261221/runbook.md](作战室体检与测试_20261221/runbook.md)
- 全仓质量与安全审计报告：[作战室体检与测试_20261221/audit_report.md](作战室体检与测试_20261221/audit_report.md)
- 早期四方作战室使用指南：[docs/README.md](docs/README.md)
