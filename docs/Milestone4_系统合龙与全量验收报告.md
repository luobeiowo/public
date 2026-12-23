# Milestone 4 系统合龙与全量验收报告

> **生成日期**：2026-12-07  
> **依据蓝图**：《多 Agent 指挥室内核架构设计方案（v1.1 工程定稿）》  
> **工作区**：`d:\Antigravity\多Agent共享作战室_261130\`  
> **状态**：**全系统合龙完成（Milestone 1A ~ Milestone 4 全部收官，31/31 测试全绿）**

---

## 一、Milestone 4 新增与升级文件清单

| 文件路径 | 变更类型 | 行数 | 核心职责与实现要点 |
| :--- | :---: | :---: | :--- |
| `server/core/orchestrator.mjs` | 升级 | 588 | 上线自由群聊两阶段动态接龙（`runAutonomousTurn`）：第一阶段按任务显式提及与在线健康度排出候选顺位；第二阶段串行顺次唤醒，后顺位模型实时感知前顺位刚刚发出的最新消息并自主决定 `SPEAK` 或 `PASS`；支持单轮全员 `PASS` 自动收敛、默认 3 轮上限及熔断器收敛通知；新增 `resolveUnverifiedOutput()` 与 `getRoomSnapshot()`。 |
| `server/adapters/deepseek-adapter.mjs` | 新建 | 369 | `DeepSeekAdapter`（Push 模式）：直连官方 `https://api.deepseek.com/chat/completions`，API 密钥仅在适配器内部读取，绝不进入模型上下文、日志或子进程环境；显式 opt-in 代理与 `noProxy` 策略；支持挂载不同人设（如 `hakimi`、`dafeiyu`）独立入群。 |
| `server/adapters/plugins/openai-compat.mjs` | 新建 | 25 | 通用 `OpenAI-Compatible API` 插件模板（适配 Ollama / vLLM / Qwen / OpenRouter 等）。 |
| `server/adapters/plugins/generic-cli.mjs` | 新建 | 151 | 通用 `Generic CLI Wrapper` 插件模板，内置最小环境白名单、`L0` 安全门禁与超时进程树强杀。 |
| `server/adapters/adapter-registry.mjs` | 新建 | 82 | 标准化适配器插件总线注册表，支持内置工厂与 JSON 配置驱动加载、全员 `healthCheckAll()` 与 `abortAll()`。 |
| `server/web-bridge.mjs` | 切流升级 | 584 | 导出 `createWarroomServer()` 并完成核心调度切流至 `RoomOrchestrator`；挂载仅本机回环的 `/api/adapter/*` 通道；严格分离人类控制台平面令牌（`warroom_human_token` / `X-Human-Token`）与 MCP 会话令牌；上线 `/api/command`、`/api/grant`、`/api/revoke`、`/api/approval/decide`、`/api/blackboard/decide`、`/api/unverified/resolve`、`/api/stop`；**同步修复现网 `getFullState()` 清空 `meta` 与重复 SSE 心跳定时器缺陷**。 |
| `web/dashboard.html` | 升级 | 1386 | 新增顶部成员胶囊 `L0~L3` 权限徽章 + 倒计时 + 一键 `降回 L0`；三模式切换器（`autonomous` / `mention` / `cross-review`）；置顶挂起审批卡片（`#approvalGateBar`）；消息流 `PASS` 静默折叠灰条（`.pass-bar`）、`invalid_output` 警告隔离条（`.unverified-bar`，支持手动确认/丢弃）与收敛提示条；右侧新增公共白板（`#blackboardPanel`）与提案/冲突裁决按钮。 |
| `tests/milestone4-e2e.test.mjs` | 新建 | 325 | 零依赖端到端集成测试：覆盖验收用例 10、双核 + DeepSeek 自由群聊两阶段接龙与全员 `PASS` 收敛、真实 HTTP/SSE 状态同步、人机令牌分离、`grant/approval/revoke`、白板裁决与全局 `/stop`。 |

---

## 二、安全验收用例 1 ~ 10 全量过关矩阵

| 用例编号 | 验收要求 | 对应验证模块与实测结果 |
| :---: | :--- | :--- |
| **用例 1** | 默认 `L0` 隔离验证 | `core-security.test.mjs`：默认 `L0` 下读取、写入、命令执行全部拦截并返回 `L0_PERMISSION_DENIED`。 |
| **用例 2** | `L1` 路径穿越与目录联接防护 | `core-security.test.mjs`：`L1` 拒绝写入、拦截 `../` 与 `.env`/`.git/config`/`secrets.local.json`/`memory/private`，**实测拦截真实 Windows `mklink /J` NTFS 目录联接逃逸（`SYMLINK_OR_JUNCTION_DENIED`）**；`L2` 支持快照与回滚。 |
| **用例 3** | 子进程环境剥离验证 | `codex-adapter.test.mjs` + `codex-boundary-probe.mjs`：`DEEPSEEK_API_KEY`、`GEMINI_API_KEY` 与诱饵 `WARROOM_CANARY_ENV` 均被剥离。 |
| **用例 4** | `L3` 审批指纹与 `/revoke` 强杀回执 | `core-security.test.mjs`：参数篡改返回 `APPROVAL_DIGEST_MISMATCH`；单次消费后防重放；`/revoke` 联动 `taskkill /T /F` 强杀真实父子进程树并作废待审批卡片。 |
| **用例 5** | 白板乐观锁与并发冲突不覆盖 | `core-memory.test.mjs` + `milestone3-dualcore.test.mjs`：过期 `base_version` 不覆盖现状，进入 `conflict_queue` 待人类裁决。 |
| **用例 6** | 异常与 `/stop` 急停可观测 | `core-runtime.test.mjs` + `core-security.test.mjs` + `milestone4-e2e.test.mjs`：强杀失败进入 `terminate_pending` 并锁定新授权；`/stop` 全员降回 `L0` 并激活熔断器。 |
| **用例 7** | CLI 直接访问边界验证 | `codex-boundary-probe.mjs`：真实 `codex.exe`（`gpt-6-luna`）工具面完全收口（`observedToolItems: []`），未读出沙箱外 `canary-secret.txt`；`codex sandbox` 探测返回 `exitCode: 2`；默认保持 `osIsolationVerified = false`（仅 `L0`）。 |
| **用例 8** | 结构化输出 Fail-Closed | `core-protocol.test.mjs` + `milestone3-dualcore.test.mjs`：缺失/重复/尾部越界/非法 JSON/`__proto__` 一律标记 `invalid_output` 隔离；正文夹带 `/grant` 被拦截。 |
| **用例 9** | 控制通道认证与 MCP 断线撤权 | `milestone3-dualcore.test.mjs` + `milestone4-e2e.test.mjs`：未认证 `401`、跨站 `Origin`/`X-Forwarded-For`/伪造 `Host` 返回 `403`、MCP 令牌在人类平面被拒 `403`、`nonce` 重放拦截 `409`、断线自动吊销会话与 `L1` 权限、密钥轮换后 `401` 自动重握手。 |
| **用例 10** | 密钥隔离与显式代理配置 | `milestone4-e2e.test.mjs`：`DeepSeekAdapter`、`OpenAiCompatAdapter`、`GenericCliAdapter` 密钥均不进入请求正文/日志/子进程环境，`NO_PROXY` 仅在显式配置时生效。 |

---

## 三、全量命令与测试结果

1. **语法静态检查（`node --check`）**：Milestone 4 全部新增/修改 `.mjs` 文件 **7/7 通过（exit 0）**。
2. **现网 MCP 回归自检**：`node server/mcp-server.mjs --self-test` 输出 `SELF_TEST_OK`（exit 0）。
3. **全量单元测试与 HTTP/SSE 端到端集成测试**：
   ```powershell
   node --test tests/core-protocol.test.mjs tests/core-memory.test.mjs tests/core-runtime.test.mjs tests/codex-adapter.test.mjs tests/core-security.test.mjs tests/milestone3-dualcore.test.mjs tests/milestone4-e2e.test.mjs
   ```
   - **结果**：**31/31 全部通过（0 fail / 0 skipped，总耗时 2639.57ms）**。

---

## 四、本机启动与接入指引

1. **启动重构后的作战室服务**：
   ```powershell
   D:\nodejs\node.exe d:\Antigravity\多Agent共享作战室_261130\server\web-bridge.mjs --port 18960 --host 127.0.0.1
   ```
2. **浏览器控制台**：打开 `http://127.0.0.1:18960/` 即可使用三模式切换、顶部 `L0~L3` 权限胶囊、挂起审批卡片与公共白板裁决面板。
3. **Antigravity MCP 接单**：[mcp_config.json](file:///C:/Users/33864/.gemini/config/plugins/agent-warroom/mcp_config.json) 已指向 `server/mcp-server.mjs`，服务启动后自动读取 `data/runtime/mcp-antigravity.key` 完成鉴权握手与心跳保活。
