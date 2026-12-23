# Step 0 现状盘点与改造切入点报告

> **生成日期**：2026-12-07  
> **依据蓝图**：《多 Agent 指挥室内核架构设计方案（v1.1 工程定稿）》  
> **工作区**：`d:\Antigravity\多Agent共享作战室_261130\`  
> **阶段状态**：Step 0 只读现状侦察与实施评估完成（未修改或创建任何业务代码文件）

---

## 一、现有项目代码全量盘点

### 1. 目录结构与现网运行态
项目根目录为 `d:\Antigravity\多Agent共享作战室_261130\`，采用**零外部 npm 依赖**的纯 Node.js ESM（`.mjs`）架构（原生 `node:sqlite` / `node:http` / `node:https` / `node:crypto` / `node:child_process`）：

- **服务端核心（`server/`）**：
  - `server/db.mjs`（351 行）：SQLite WAL 数据库初始化、表结构迁移、`@mention` 解析、`runners.json` 加载。
  - `server/tools.mjs`（1383 行）：6 个 MCP 工具实现、CLI 子进程执行器 `runRunnerCommand`、预算化上下文拼接（`selectBudgetedMessages` / `buildMultiTurnMessages` / `buildCodexScriptPrompt`）。
  - `server/fast-llm.mjs`（1368 行）：DeepSeek / Gemini / OpenAI 兼容 HTTPS 流式直连、动态人设 System Prompt、非流式工具调用循环（最多 3 轮）、轻量群聊路由器 `routeGroupChat`、会话整理 `summarizeWarroomSession`。
  - `server/agent-tools.mjs`（318 行）：已有初步只读/写草案安全沙箱（`read_project_file`、`list_task_artifacts`、`write_task_draft`，含 `realpathSync` 校验与黑名单正则）。
  - `server/web-bridge.mjs`（1549 行）：HTTP + SSE 推送 + 远端口令鉴权 + 串行接力调度（`runSequentialQueue` / `runSingleAgentTurn`）+ `/mcp` Streamable HTTP 入口。
  - `server/mcp-server.mjs`（442 行）：stdio JSON-RPC MCP 服务（兼容 `Content-Length` 与换行分隔两种帧格式）+ `--cli` + `--self-test`。
- **前端与配置**：
  - `web/dashboard.html`（1267 行）：原生 HTML/CSS/JS 单文件控制台（支持桌面双栏与移动端三 Tab）。
  - `data/runners.json`：本地 CLI 运行器配置（`dafeiyu` 指向 `dsh.cmd`，`codex` 指向 `codex.exe`，`gemini` 禁用）。
  - `data/secrets.local.json`、`data/remote-auth.json`、`data/warroom.db`：凭据与状态数据。
  - `scripts/hakimi-listener.mjs`：早期长轮询脚本（轮询 `/api/hakimi/wait`）。
- **当前进程状态**：`18960` 端口的 `web-bridge.mjs` 当前未运行；但有 2 个 stdio `mcp-server.mjs` 常驻进程在线（`--agent hakimi` PID 6996 由 Antigravity 拉起；`--agent codex` PID 25976 由 Codex 宿主拉起）。

---

### 2. 前后端通信协议与消息数据结构

#### （1）通信协议与鉴权现状
- **实时推送**：`GET /api/stream`（SSE），每次状态变更或模型流式输出（120ms 节流）时，通过 `event: state` **全量广播** `getFullState()` 快照（含 `agents`、最近 60 条 `messages`、最近 40 条 `tasks`、`inflight`、`queuedTargets`、`runtimeRoster`、`settings`、`geminiContext`）。
- **HTTP REST 控制面**：
  - `GET /api/state`、`GET/POST /api/settings`、`GET /api/remote-info`、`POST /api/remote-info/rotate`
  - `POST /api/post`（支持 `group` / `duty` / `parallel` 三种旧模式）、`POST /api/chat/stop`、`POST /api/message/retry`、`POST /api/export-summary`
  - `POST /api/task/create`、`POST /api/task/update`、`GET /api/task/artifact`、`POST /api/summon`、`POST /api/shutdown`
  - `GET /api/hakimi/wait`、`POST /api/hakimi/reply`、`POST /mcp`（仅校验 `isTrustedLocalRequest`）
- **鉴权模型**：本机回环且无 `x-forwarded-for`/`cf-connecting-ip`/`x-real-ip` 且 `Host` 为 `localhost`/`127.0.0.1`/`[::1]` 时直接放行；非本机请求需 32 位 hex `remoteAuth.token`（`?token=` 换 `HttpOnly` Cookie 或 `Bearer`）。

#### （2）SQLite 数据结构（`server/db.mjs`）
| 表名 | 核心字段 | 备注 |
| :--- | :--- | :--- |
| `agents` | `id, display_name, emoji, role, last_seen_at` | 固定预置 `hakimi / dafeiyu / codex / gemini / boss` |
| `messages` | `id, topic, sender, content, mentions_json, reply_to, model_id, meta_json, created_at` | `meta_json` 存耗时、通道、状态、工具调用记录 |
| `tasks` | `id, title, description, status, priority, creator, assignee, reviewer, result_summary, review_comment, active_writer, created_at, updated_at` | 已有 `output/task-<N>/` 产物目录和 `active_writer` 写锁 |
| `agent_cursors` | `agent_id, last_read_message_id, updated_at` | 未读 `@mention` 游标 |

---

### 3. 现有各模型调用与上下文拼接方式

| 成员 | 当前调用通道 | 上下文拼接方式 | 当前工具/隔离能力 |
| :--- | :--- | :--- | :--- |
| **DeepSeek** (`dafeiyu` / 网页版 `hakimi`) | `fast-llm.mjs` 直连 `api.deepseek.com/chat/completions`（`proxyUrl: ''` 不走代理） | `buildDynamicSystemPrompt()` + `buildMultiTurnMessages()`（`selectBudgetedMessages` 18 条 / 14000 字符预算，近 6 条与 `reply_to` 保留 2800 字符，旧消息压缩至 220 字符 + 活跃任务块） | `mode === 'work'` 时开放 3 轮非流式工具调用（`agent-tools.mjs` 白名单读/写草案） |
| **Gemini** (`gemini` / `hakimi` 备选) | `fast-llm.mjs` 通过 HTTP `CONNECT` 代理（默认 `127.0.0.1:7890`）连 Google AI Studio SSE，内置模型降级链（`gemini-4-hydrogen` → `3.5-flash-lite` 等） | 同上，转换为 `geminiContents`（`user`/`model` 交替）；工具模式与 `google_search` Grounding 已互斥隔离 | 同上；无 Key 时退化为右侧栏手动复制/回填 |
| **Codex** (`codex`) | `tools.mjs` `runRunnerCommand()` 调本地 `codex.exe`（若配置 `openaiApiKey` 则改走 OpenAI 兼容 API） | `buildCodexScriptPrompt()`：拼装为单段纯文本剧本（System Prompt + 本地时间 + 任务块 + 16 条预算化记录 + 最新消息），经 `stdin` 管道传入 | 仅传 `--sandbox read-only`，**全量继承 `process.env`** 且 `cwd` 指向整个 `d:\Antigravity` |
| **Antigravity 主脑** (`hakimi`) | ① 插件 `mcp_config.json` 启动 stdio `mcp-server.mjs --agent hakimi` 直连 SQLite；② 遗留 `/api/hakimi/wait` 长轮询 | 主动调用 `warroom_status` / `warroom_read` 拉取 | **绕过 `web-bridge.mjs` 中枢**，无任务队列绑定、无会话鉴权、写库不触发 SSE 推送 |

### 4. 本次代码扫描额外发现的 5 个关键现网缺陷（改造时同步根治）
1. **高优 Bug — `meta` 在 `getFullState()` 中被静默清空**：`server/web-bridge.mjs`（L240-L247）调用 `normalizeMessageRow(row)` 后（该方法已将 `meta_json` 解析为 `m.meta` 并移除了 `meta_json` 字段），又判断 `if (m.meta_json)` 导致 `meta` 被覆盖为 `null`；且 `runSingleAgentTurn`（L597-L606）落库 `meta` 时漏传了 `toolCalls`。
2. **安全缺口 — CLI 环境与目录零剥离**：`server/tools.mjs`（L397-L408）将 `{ ...process.env }` 全量注入子进程且 `cwd` 为整个工作区，超时/急停仅用 `child.kill('SIGTERM')`，在 Windows 上无法保证强杀子进程树。
3. **安全缺口 — MCP 控制面无鉴权且允许身份伪造**：`server/tools.mjs`（L1045）所有工具均接受 `args.as_agent` 覆盖当前身份，`/mcp` 仅靠 `trustedLocal` + `?agent=` 查询参数，不满足 v1.1 验收用例 9。
4. **重复定时器小缺陷**：`server/web-bridge.mjs`（L769-L777）的全局 `: ping` 与 L1002 的单连接 `: keepalive` 存在两套 15s SSE 心跳。
5. **缺少内核核心原语**：现网尚无 `PermissionGrant` 动态权限状态机、`blackboard.json` 单写者乐观锁、私有记忆隔离目录、`<room_meta>` 尾部协议解析与 `SPEAK / PASS` 两阶段接龙，以及脱敏审计日志 `logs/audit.jsonl`。

---

## 二、Windows 本地运行环境与 Codex CLI 核验结果

### 1. 基础运行环境
- **操作系统**：`Microsoft Windows NT 10.0.26200.0`（Windows 11 CoreCountrySpecific 64-bit，`zh-CN`，默认控制台代码页 **CP936 / GBK** —— 印证 v1.1 强制子进程 `UTF-8` 的必要性）。
- **Node.js**：`v26.13.1`（`D:\nodejs\node.exe`），原生支持 `node:sqlite`、`AbortController`、`crypto`。
- **Windows 管控工具**：`taskkill.exe`、`icacls.exe`、`runas.exe` 均位于 `C:\WINDOWS\system32\`；当前为标准用户令牌（无 `SeAssignPrimaryToken` / `SeCreateToken` 特权）。

### 2. Codex CLI 实测核验
- **路径与版本注意**：`codex` **不在系统全局 `PATH` 中**，实际二进制位于：  
  `C:\Users\33864\AppData\Local\OpenAI\Codex\bin\9e1da79431da526b\codex.exe`（约 373.7 MB 独立原生 Rust 可执行文件），实测版本 **`codex-cli 0.167.0-alpha.4.1`**。
- **鉴权与连通性（经 `codex doctor` 实测）**：
  - 使用官方 ChatGPT 账号登录态（`C:\Users\33864\.codex\auth.json`，`stored auth mode: chatgpt`，无硬编码 API Key），默认 `config.toml` 模型 `gpt-6.2-sol`，已验证可直连 OpenAI Responses WebSocket（HTTP 101）。
- **`codex exec` 支持的关键只读 / 沙箱 / 隔离参数**：
  - `-s, --sandbox <read-only | workspace-write | danger-full-access>`：模型生成 shell 命令的沙箱级别。
  - `--no-daemon`（顶层参数，须放在 `exec` 之前）：强制不连接后台 `app-server-daemon`，每次调用独立进程生命周期，便于超时/急停精准强杀。
  - `--ephemeral`：不写本地会话 rollout 文件。
  - `--ignore-user-config`：跳过加载 `$CODEX_HOME/config.toml`（切断用户 MCP Servers / hooks），但仍保留 `CODEX_HOME` 下的 `auth.json` 登录态。
  - `--ignore-rules`：跳过用户与项目 `.rules` 执行策略文件（**当前 `runners.json` 尚未启用，建议 Milestone 1 补上**）。
  - `--skip-git-repo-check`：允许将 `cwd` 指向空沙箱目录而非 Git 仓库。
  - `--disable <FEATURE>`（可重复）：经 `codex features list` 实测，该版本默认开启了 `shell_tool`、`unified_exec`、`computer_use`、`browser_use`、`plugins`、`apps`、`hooks`、`memories` 等高危本地工具特性，启动参数层可尝试用 `--disable` 逐项关闭，并配合 `-c shell_environment_policy.inherit=none` 截断子 shell 环境变量继承。
  - `--json` + `--color never` + `--output-schema <FILE>` + `-o <FILE>`：原生支持 JSONL 事件输出、禁用 ANSI 颜色、支持 JSON Schema 约束终态输出。
- **非交互模式 I/O 特性与现网日志（`logs/codex-runner.log`）实证**：
  - **输入**：支持 `-` 从 UTF-8 `stdin` 读入 Prompt，彻底规避 Windows `cmd.exe` 8191 字符上限与引号注入。
  - **输出**：`--json` 按行输出 JSONL：`thread.started` → `turn.started` → *（18~52 秒静默深度思考，期间无 token delta）* → `item.completed`（`item.type === "agent_message"` **一次性吐出完整正文**）→ `turn.completed`（附带 `usage` token 统计，可用于 v1.1 预算熔断）；失败时输出 `error` + `turn.failed`。
  - **已暴露的稳定性坑**：现网日志显示，当 `models_manager` 刷新模型列表超时时，不传 `-m` 会偶发退化到 `gpt-6.1-sol`，触发 ChatGPT 账号不支持报错（`exitCode: 1`）；Milestone 1 需通过显式 `-m` 固定可用模型。
  - **进程树结构与核心安全研判（关键）**：
    - 直接 `spawn(codex.exe, ..., { shell: false, windowsHide: true })` 无 `cmd.exe` 中间层；但一旦 Codex 内部调用 `shell_tool` / `unified_exec` / MCP，会派生孙进程，故强杀必须使用 **`taskkill /PID <pid> /T /F`** 并通过 `Win32_Process` 核验残余进程，绝不能仅用 `child.kill('SIGTERM')`。
    - **触发 v1.1 红线的关键实测发现**：`codex doctor` 明确报告 **`denied-read restrictions: false`**（`denied-read rules: 0`）。这意味着即便传入 `--sandbox read-only`，Codex 进程仍以当前登录用户（`33864`）身份运行，其只读沙箱**只拦写不拦读**，无法阻止直接读取 `secrets.local.json`、`~/.ssh` 等用户可读文件。
    - **对应 Milestone 1 决策**：严格遵守 v1.1 第五章与验收用例 7 —— 接入 Codex CLI 时先以 **`L0` 纯文本提案模式**落地，叠加 `--no-daemon --ignore-user-config --ignore-rules --ephemeral --sandbox read-only --disable shell_tool --disable unified_exec --disable computer_use --disable browser_use --disable hooks --disable plugins --disable apps` + 空工作目录 + 最小化环境白名单，并在 Milestone 1 实测“禁用工具是否真正阻止直接读盘/连网”以及评估 Windows OS 级隔离方案（如独立低权沙箱账户 / `codex sandbox` 受限令牌 / WSL2 或容器）；未通过验收用例 7 前，绝不向 Codex 开放文件代理写权或命令执行权。

---

## 三、Step 0 改造切入点设计

### 1. `web/dashboard.html` 复用清单与最小新增 UI 控件

#### （1）可直接复用的现有组件
- **整体暗色视觉体系与响应式框架**：`:root` 色彩变量、双栏桌面布局、768px 以下移动端底部三 Tab 切换（`#mobilePanels` / `.mobile-tabs`）与底部抽屉式 Modal。
- **SSE 实时引擎与断线自愈**：`connectSse()`（指数退避重连、`visibilitychange` / `online` 自动补拉 `fetchState()`）、`#sseBadge` 状态指示灯。
- **消息流与流式卡片**：`#messages`、`.msg.inflight`（带 `.typing-dot` 与耗时计时）、`#queue-banner` 接力排队条、`#stopTurnBtn` 急停按钮、单条消息的 `🔄 重试` 与 `@` 高亮渲染。
- **右侧看板与弹窗骨架**：`#tasksPanel` 任务卡片与产物预览（`#exportModal` 可复用为通用只读预览/冲突对比/审计查看弹窗）、`#settingsModal`（API Key / 代理配置）、`#toast` 轻提示。

#### （2）需要新增的最小 UI 状态控件清单（对齐 v1.1 六.3）
| 位置 | 控件名称 | 最小功能说明 |
| :--- | :--- | :--- |
| 顶部 `#roster` 成员胶囊 | **实时权限徽章 + 一键收回** | 每个成员旁常驻显示 `L0`(灰) / `L1`(蓝) / `L2`(橙) / `L3`(红 + 剩余倒计时)，非 `L0` 时提供一键 `降回 L0` 按钮；点击可快速打开授权弹窗。 |
| 聊天输入栏 `#chatMode` | **三模式选择器升级** | 对齐 v1.1 三模式：`autonomous`（自由群聊接龙）、`mention`（精准 `@` 点名）、`cross-review`（流水线互审）；输入框兼容解析 `/grant`、`/revoke`、`/approve`、`/reject`、`/review`、`/stop` 指令。 |
| 消息流 `#messages` | **静默折叠条（`PASS`）** | 模型返回 `PASS` 时不生成完整气泡，仅渲染紧凑灰条（如 `Codex · 已阅无异议 (PASS) · 18:52`），可展开查看原因摘要。 |
| 消息流 `#messages` | **未验证输出警告条（`invalid_output`）** | 当模型 `<room_meta>` 缺失或校验失败时，不自动以正式群消息发布，仅在控制台以醒目黄/红边框折叠展示原始文本，由人类决定“重试 / 丢弃 / 手动确认”。 |
| 聊天区上方 / 侧栏 | **挂起审批门卡片区（Approval Gate）** | 仅在有 `waiting_approval` 任务时弹出置顶卡片，显示 `grant_id`、申请模型、动作类型、规范化真实路径/完整命令与参数哈希，提供【单次放行】【限时放行】【拒绝并附理由】三按钮。 |
| 右侧新增 Tab / 折叠卡 | **公共白板与冲突裁决面板（Blackboard）** | 展示当前 `version`、`goal`、`confirmed_constraints`（人类确认硬约束）、`agent_status`、`open_risks`，以及 `pending_proposals` / 乐观锁冲突队列的【采纳为约束】【驳回】按钮。 |
| 急停回执与状态机标签 | **确定性状态枚举 + `/stop` 回执条** | 在 `.msg.inflight` / 任务项上严格展示 `queued` / `running` / `waiting_approval` / `completed` / `failed` / `cancelled` / `timed_out` / `terminate_pending`（绝不将超时/异常伪装为 `PASS`）。 |

---

### 2. `server/` 平行重构模块文件树（平滑替换策略）

采用 **“平行搭建 `server/core/` + `server/adapters/`，由 `web-bridge.mjs` 按功能开关逐步切流，旧 `tools.mjs` / `fast-llm.mjs` 过渡期保底”** 的策略，确保每完成一个 Milestone 即可独立跑通安全验收用例且不破坏现网可用性：

```text
server/
├── web-bridge.mjs                # [现有→渐进瘦身] HTTP/SSE 网关、控制台认证与路由转发，逐步切流至 core/
├── mcp-server.mjs                # [现有→升级] 薄 stdio MCP 桥接层（通过本地鉴权 HTTP 对接 Orchestrator）
├── db.mjs                        # [现有→保留兼容] SQLite WAL 连接与旧表维护（过渡期保留）
├── tools.mjs                     # [现有→过渡期保留] 旧执行逻辑，Milestone 3-4 完成后下线重复部分
├── fast-llm.mjs                  # [现有→过渡期保留] 复用其成熟的 SSE 流消费与代理连接器
├── agent-tools.mjs               # [现有→迁入 core/proxy/] 现有白名单路径校验逻辑升级为统一受控代理
│
├── core/                         # [新建] 指挥室内核（Room Orchestrator）
│   ├── protocol.mjs              # <room_meta> 解析器、ANSI 剥离、严格 Schema 校验与 invalid_output 隔离
│   ├── state-machine.mjs         # 调用任务状态机 (queued→running→waiting_approval→终态) 与预算/轮次熔断器
│   ├── orchestrator.mjs          # 三模式调度中枢（autonomous 两阶段接龙 / mention / cross-review）
│   ├── command-parser.mjs        # 人类指挥官快捷指令解析（/grant /revoke /approve /reject /review /stop）
│   ├── control-auth.mjs          # 人类控制台会话鉴权 vs MCP 客户端鉴权分离（防模型文本提权/CSRF/重放）
│   ├── process-killer.mjs        # Windows 进程树强杀（taskkill /T /F）+ Win32_Process 核验与 KillReport
│   ├── audit-log.mjs             # 脱敏审计账本写入器（logs/audit.jsonl，过滤密钥与长思维链）
│   ├── memory/
│   │   ├── blackboard.mjs        # 公共白板单写者服务（memory/shared/blackboard.json + version 乐观锁 + 冲突队列）
│   │   ├── chat-history.mjs      # 群聊滚动流水 + 异步阶段摘要（保留来源指针与未解决风险）
│   │   └── private-memory.mjs    # 模型私有记忆隔离服务（memory/private/<agent_id>/，按身份鉴权读写）
│   └── security/
│       ├── grant-manager.mjs     # PermissionGrant 生命周期（密码学随机 grant_id、过期定时回收、撤权联动强杀）
│       ├── approval-gate.mjs     # 高危动作挂起审批队列（动作摘要绑定，参数任何变更自动作废）
│       ├── file-proxy.mjs        # L1/L2 受控文件代理（realpath 规范化、硬编码红线黑名单、写前快照回滚）
│       └── command-proxy.mjs     # L3 受控命令代理（逐条审批绑定、工作目录与短时有效期校验）
│
└── adapters/                     # [新建] 标准化模型插件总线（Adapter Bus）
    ├── base-adapter.mjs          # BaseAgentAdapter 抽象基类（mode / invoke / abort / healthCheck）
    ├── adapter-registry.mjs      # 插件注册表与动态扩展槽加载器（读取 config/adapters.json）
    ├── codex-adapter.mjs         # Push 模式：Codex CLI 受控适配器（最小环境白名单 + JSONL 解析 + 进程树强杀）
    ├── antigravity-adapter.mjs   # Pull / MCP 模式：待办队列 + 会话心跳 + 每任务 grant/nonce 绑定 + 断线撤权
    ├── deepseek-adapter.mjs      # Push 模式：DeepSeek 官方 API 直连适配器（显式代理策略，密钥不出适配器）
    └── plugins/                  # 预留扩展槽模板（OpenAI-Compatible API / Generic CLI Wrapper）
        ├── openai-compat.mjs
        └── generic-cli.mjs
```

**平行切换路径**：
- **Milestone 1**：只落地 `core/protocol.mjs`、`core/state-machine.mjs`、`core/memory/`、`core/process-killer.mjs`、`core/security/file-proxy.mjs`、`adapters/codex-adapter.mjs`（默认 `L0`），旧路由完全不受影响，新增 `/api/v2/...` 或切换开关验证安全用例 1/2/3/7/8。
- **Milestone 2**：补齐 `grant-manager.mjs`、`approval-gate.mjs`、`command-proxy.mjs`、`audit-log.mjs`、`command-parser.mjs`，跑通安全用例 4/6。
- **Milestone 3**：上线 `control-auth.mjs` + `antigravity-adapter.mjs` + 改造 `mcp-server.mjs` 为薄鉴权代理，打通双核会师与白板并发，跑通安全用例 5/9。
- **Milestone 4**：启用 `orchestrator.mjs` 两阶段接龙与 `deepseek-adapter.mjs` / `plugins/`，把 `web-bridge.mjs` 全面切至 `core/` 并清理旧代码。

---

### 3. 当前本地运行时下，Antigravity 作为 Pull / MCP 适配器的最佳接入与鉴权方案

结合 Antigravity 当前通过 `C:\Users\33864\.gemini\config\plugins\agent-warroom\mcp_config.json` 常驻挂载 `server/mcp-server.mjs --agent hakimi` 的 **stdio MCP 进程**，以及原生支持同步工具调用和后台事件驱动唤醒的运行特性，最顺畅且严格满足 v1.1 安全的方案如下：

#### （1）交互架构：Stdio MCP 薄代理 → 中枢回环控制接口（放弃直连 SQLite）
- **为什么不让 MCP 继续直连 `warroom.db`**：直连 SQLite 会绕过 `Room Orchestrator` 的单写者白板锁、权限校验、任务状态机与 SSE 广播，也无法感知 `/stop` 急停与撤权。
- **推荐链路**：  
  `Antigravity Agent` ──(stdio JSON-RPC)──▶ `server/mcp-server.mjs`（薄代理，持有客户端凭据）──(仅本机 `127.0.0.1:18960` HTTP)──▶ `web-bridge.mjs` (`AntigravityAdapter`)
- **新增标准化 Pull MCP 工具集**：
  1. `warroom_pull_poll(wait_ms?)`：刷新在线心跳并领取属于 `antigravity` 的待办任务包（返回 `invocation_id`、`task_id`、`grant_id`、当前权限快照、白板摘要、滚动消息与自身私有记忆）。
  2. `warroom_pull_submit(invocation_id, grant_id, nonce, content, room_meta)`：回传结构化结果（`SPEAK`/`PASS`、`board_patch`、`private_note_append`），中枢校验通过后自动落库、更新状态机并 SSE 推送控制台。
  3. `warroom_pull_heartbeat()` / `warroom_pull_ack_cancel(invocation_id)`：维持在线态并响应 `/stop` 或 `/revoke`。
  4. 现有 `warroom_status` / `warroom_read` 同步改由中枢代理返回，按 `agent_id` 强制过滤记忆范围。
- **两种触发方式（兼容日常与沉浸协作）**：
  - **按需接单模式（默认，零空转 Token）**：中枢将任务入队后在看板显示“待 Antigravity 接单”，指挥官在 Antigravity 窗口触发接单后，由 Agent 调用 `warroom_pull_poll` → 处理 → `warroom_pull_submit`。
  - **主动值守模式（进入长时间协作时按需开启）**：通过异步后台任务启动轻量鉴权等待脚本（升级版 `scripts/hakimi-listener.mjs`），有新任务入队时脚本退出并触发 Antigravity 系统的事件驱动唤醒（Reactive Wakeup），零轮询空耗上下文即可自动领单回传。

#### （2）鉴权与防伪造安全细节（严格对齐 v1.1 第三章 & 验收用例 9）
1. **彻底移除 `as_agent` 身份覆盖**：MCP 工具参数不再允许通过 `as_agent` 冒充 `boss` 或其他模型；请求身份完全由服务端签发的客户端会话决定。
2. **双层本机凭据（Bootstrap Key → 短期 Session Token）**：
   - 中枢启动时用 `crypto.randomBytes(32)` 生成仅当次运行有效的启动密钥，写入 `data/runtime/mcp-antigravity.key`（并通过 Windows `icacls` 设为仅当前用户可读，严禁写入日志、前端或任何 Push CLI 子进程环境）。
   - `mcp-server.mjs` 启动时读取该密钥，向 `POST http://127.0.0.1:18960/api/adapter/session/open` 换取绑定 `agent_id`、`pid` 与 `expires_at` 的短期 `session_id` + `session_token`（内存持有，不落盘）。
3. **每任务授权绑定 + 单次 `nonce` 防重放**：
   - 中枢下发每个 Pull 任务时附带不可猜测的 `invocation_id`、`grant_id` 与一次性 `nonce`。
   - `warroom_pull_submit` 及任何受控代理调用必须携带 `Authorization: Bearer <session_token>` + `X-Warroom-Session: <session_id>` + `{ invocation_id, grant_id, nonce, timestamp }`（或 HMAC-SHA256 签名）；中枢维护已消费 `nonce` 集合与时间窗校验，重放直接拒绝（`409`/`401`）。
4. **断线即撤权（Disconnect Revocation）**：
   - `mcp-server.mjs` 每 10s 上报心跳，且监听 `process.stdin.on('end')` 主动调用 `/api/adapter/session/close`。
   - 一旦心跳超时（默认 25s）或断开连接，中枢立即吊销该 `session_token` 及所有关联的活跃 `grant_id`，将进行中任务置为 `cancelled`，旧任务凭证彻底失效；若未携带可验证任务身份，只降级为 `L0` 文本提案，绝不开放任何有副作用工具。
5. **来源校验与人类控制面隔离**：
   - `/api/adapter/*` 与 `/mcp` 仅监听回环地址，强制校验 `Host` 为 `127.0.0.1`/`localhost`，拒绝任何带 `Origin` 或 `X-Forwarded-*` 头的请求（防止浏览器页面或 DNS Rebinding 跨站攻击本机接口）。
   - `/grant`、`/revoke`、`/approve`、`/reject`、`/stop` 等人类特权指令**严格隔离在独立的人类控制台会话令牌下**，任何来自 MCP 适配器或模型正文里的指令文本一律视为不可信纯文本，绝不触发权限变更。
