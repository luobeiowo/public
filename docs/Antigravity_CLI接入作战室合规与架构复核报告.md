# 四方共享作战室接入 Antigravity CLI（`agy`）合规与架构复核报告

- **复核日期**：2026-12-04
- **审查性质**：纯只读核验（未修改任何代码、未安装 CLI、未运行会改变配置的命令、未读取任何认证凭据）
- **总体裁决**：**触发评审稿第 3 节阻断性检查，正式建议暂停（STOP）**

经核查 Google Antigravity 最新官方 FAQ 原文，**在消费级 Google AI Pro / Ultra 套餐下，将 `agy` 包装进第三方多 Agent 应用（四方共享作战室）明确属于官方“不支持”且存在违反服务条款（ToS）/ 账号受限风险的形态**。按照评审稿第 3 节阻断原则，应暂停将个人订阅的 `agy` CLI 接入作战室后端，改为保留 Gemini API Key 并在官方 Antigravity App 中通过 `agent-warroom` MCP 反向协同。

---

## 一、核心风险结论与官方 FAQ 逐字证据

### 1. 官方 FAQ 逐字原文（核验来源：`https://antigravity.google/docs/faq.md`，核验日期：2026-12-04）

1. **关于第三方软件使用 Antigravity 登录态**
   - 章节：`Why can’t I use third-party software (such as Claude Code, OpenClaw, or OpenCode) with my Antigravity login?`
   - 原文：
     > "Using third-party software, tools, or services to access Antigravity is a violation of our Terms of Service and severely degrades the experience for legitimate product users. Such actions can result in suspension or termination of your account. To use a third-party coding agent with Gemini, we recommend using a Gemini Enterprise or Google AI Studio API key."
2. **关于在第三方编码 Agent / 应用中包装 `agy` 无头模式**
   - 章节：`Can I use Antigravity CLI headless mode in third-party coding agents or automate account switching?`
   - 原文：
     > "Antigravity CLI headless mode (`agy -p`) is intended for direct scripting and CI workflows. Wrapping `agy` inside third-party coding agents or applications, or automating account rotation, is not supported under consumer plans."

### 2. 风险判断说明

- **风险存在且不可忽略**：虽然单人自用、不提取 OAuth 凭证、不搞多号池或代理轮换，客观上触发风控的几率低于公开反代工具，但把 `agy` 接入 Node.js 作战室 Web 后端供 `hakimi` 调用，直接撞在上述第 2 条的字面限制上。
- **后果不对称**：一旦触发风控，可能波及个人 Google AI Pro / Ultra 订阅资格乃至主 Google 账号，不建议用主号安全换取聊天 API 费用。
- **零封号风险替代路径**：作战室网页端 `hakimi` 继续使用 Google AI Studio / Gemini API Key（官方 FAQ 明确推荐方式）；需要动用 Pro / Ultra 订阅额度时，直接在官方 Antigravity App 中由主脑处理，并通过官方支持的 `agent-warroom` MCP 回帖同步。

---

## 二、对评审稿第 13 节 8 项核验清单的逐条复核

### 1. 当前仓库实际调用链与关键代码位置（只读实测）

- `server/fast-llm.mjs:78-154`：`getAgentRuntimeInfo()` 中 `hakimi` 仅识别 Gemini API Key 分支，无独立 `agy` Runner 逻辑。
- `server/fast-llm.mjs:190`：`hasFastLlmConfig(agentId)` 将 `gemini` 与 `hakimi` 绑定到同一个 `Boolean(s.geminiApiKey)`。
- `server/fast-llm.mjs:196-197`：`hakimi` 默认人设硬编码为网页端“哈基米快速分身”。
- `server/fast-llm.mjs:661`：`callFastLlm()` 内部同样写死了 `(agentId === 'gemini' || agentId === 'hakimi') && s.geminiApiKey`。
- `server/tools.mjs:276-490`：`createJsonStreamExtractor()` 仅实现 `codex` / `dsh` 两种解析分支；`runRunnerCommand()` 当前仅支持纯文本 `stdin` 写入。
- `server/tools.mjs:771-855`：`executeAgentWakeup()` 先判断 `if (hasFastLlmConfig(target))` 走 Fast-LLM，未命中时才读取 `data/runners.json`。
- `server/web-bridge.mjs:284-351`、`476-477`、`986`：当 `!hasFastLlmConfig('hakimi')` 时，`startBackgroundWakeup()` 与 `runSingleAgentTurn()` 会把 `hakimi` 分流到旧 `/api/hakimi/wait` 长轮询桥接，绕过 `executeAgentWakeup()`。
- `server/web-bridge.mjs:480-484`：`isCliTarget` 按目标名与配置判断，未抽象为按统一实际通道判定。
- `data/runners.json`：仅包含 `dafeiyu`、`codex`、`gemini` 三个条目，尚无 `hakimi`。
- **遗漏补充**：`web/dashboard.html:1060` 的设置栏状态展示直接读取 `s.hakimi?.model` 并默认回退 `gemini-4-hydrogen`。

### 2. `agy` CLI 本机安装状态（只读复核）

- **未安装**：`where.exe agy` 无匹配结果（`agy not on PATH`）。
- 本机当前仅安装了 Antigravity App（存在 `C:\Users\33864\AppData\Local\Programs\antigravity\resources\bin\language_server.exe` 与 `C:\Users\33864\AppData\Roaming\Antigravity\bin\agy-node.cmd`），无独立 `agy.exe`。

### 3. 官方文档支持边界核验表（核验日期：2026-12-04）

| 分类 | 能力 / 用法 | 官方结论 | 官方来源 |
| :--- | :--- | :--- | :--- |
| **明确不支持 / 违约风险** | 使用第三方软件/工具/服务通过 Antigravity 登录态访问服务 | 违反 ToS，可能导致账号暂停或终止 | `https://antigravity.google/docs/faq.md` |
| **明确不支持 / 违约风险** | 消费级套餐下将 `agy` 包装进第三方编码 Agent 或第三方应用、自动化轮换账号 | 不受支持（`not supported under consumer plans`） | `https://antigravity.google/docs/faq.md` |
| **官方明确支持** | 个人直接脚本或 CI 流水线中使用 `agy -p` / `--input-format stream-json --output-format stream-json` | 原生支持 | `https://antigravity.google/docs/cli/headless.md` |
| **官方明确支持** | Antigravity App / CLI / IDE 共享本地凭据（不设 `"modelProvider": "gemini"` 时复用订阅额度） | 原生支持 | `https://antigravity.google/docs/install.md`、`https://antigravity.google/docs/cli/reference.md` |
| **官方明确支持** | 官方 Antigravity App / CLI / IDE 通过 MCP 连接外部工具（如 `agent-warroom`） | 原生支持 | `https://antigravity.google/docs/mcp.md` |
| **官方明确支持** | 第三方编码 Agent / 应用通过 Google AI Studio API Key 或 Gemini Enterprise 接入 Gemini | 官方推荐路径 | `https://antigravity.google/docs/faq.md` |
| **文档未说明 / 404** | 公开网页端 ACP 文档、`sdk.md`、`terms.md`、`cli/permissions.md`、`cli/sandbox.md` | 上述 URL 返回 `404`（Python SDK 见本地内置指南与 GitHub `google-antigravity/antigravity-sdk-python`，权限文档见 `/docs/permissions.md`） | `antigravity.google` 实测返回码 |

### 4. 全局 MCP 配置与官方隔离能力核验

- **MCP 加载机制**（来源：`https://antigravity.google/docs/mcp.md`）：`agy` 会同时加载全局 `~/.gemini/config/mcp_config.json`、工作区 `<workspace>/.agents/mcp_config.json`，以及**已启用的全局插件自带的 MCP Server**（`"Enabled plugins can also add MCP servers."`）。
- **本机实测**：
  - `C:\Users\33864\.gemini\config\mcp_config.json` 目前为空文件；
  - `C:\Users\33864\.gemini\config\plugins\agent-warroom\mcp_config.json` 已全局安装并启用。
  - 因此 `agy` 一旦启动，**会自动加载 `agent-warroom` MCP**。
- **隔离能力短板**（来源：`https://antigravity.google/docs/cli/reference.md`、`https://antigravity.google/docs/permissions.md`、`https://antigravity.google/docs/settings.md`）：
  - `agy` 命令行参数表**不存在** `--no-mcp`、`--disable-plugins`、`--settings <path>` 等按进程隔离配置的参数。
  - 官方虽支持在 `~/.gemini/antigravity-cli/settings.json` 中配置 `permissions.deny`（如 `mcp(agent-warroom/*)`，优先级 `Deny > Ask > Allow`），且默认 `request-review` 模式下 MCP 在 headless 中会被 soft-deny，但该配置文件为**用户级全局共享**——在同一 Windows 用户下无法在不影响日常交互 CLI 的前提下做按进程硬隔离；而若改用独立 Windows 用户做 OS 级隔离，又无法在不开放凭据目录的情况下安全共享主用户的 Credential Manager 登录态。

### 5. 改造点完整性与安全边界补充

- 除最初识别的 4 处外，还补充定位到：
  1. `server/fast-llm.mjs:661` 硬编码了 `hakimi` 与 `geminiApiKey` 绑定；
  2. `web/dashboard.html:1060` 的设置栏状态展示硬编码读取 `s.hakimi?.model`；
  3. 上述“全局插件 MCP 无法按进程硬隔离”的结构性缺陷；
  4. 当前作战室支持公网隧道远端访问，若后端挂载具备工作区读写权限的本地 Agent CLI，安全暴露面会显著放大。

### 6. 推荐的官方合规方案（替代消费级 `agy` 包装）

1. **推荐方案（零封号风险、现网直接可用）**：
   - **作战室侧 `hakimi`**：继续使用 **Google AI Studio / Gemini API Key**（官方 FAQ 明确推荐给第三方多 Agent 应用的接入方式）。
   - **消费级 Google AI Pro / Ultra 额度利用方式**：保留在官方 **Antigravity App**（或本人独立使用的交互终端）中运行，需要与作战室联动时，由官方 Antigravity 主脑通过原生支持的 **`agent-warroom` MCP** 反向读写作战室消息与任务板（方向是“官方产品调外部 MCP”，而不是“第三方应用包装官方 CLI”）。
2. **商业/企业计费前提下的重新评估条件**：
   - 仅当后续改用 `GEMINI_API_KEY`（`settings.json` 配置 `"modelProvider": "gemini"`）或 **Gemini Enterprise** 商业许可并确认条款覆盖时，才按评审稿第 5~11 节实施单次任务 Runner。

### 7. 分阶段实施与回滚计划

- 因触发第 3 节合规阻断条件，**本阶段执行“不改造代码、不安装 CLI、保持现状”**，无线上变更，无需回滚。

### 8. 尚未验证的假设

- 因禁止安装 `agy` 且触发合规阻断，未在本机实机抓取 `agy --output-format stream-json` 的真实 `init` / `step_update` / `result` 负载。
- 未抓取 `https://antigravity.google/terms` 法律正文全文（上述合规结论均基于官方 `https://antigravity.google/docs/faq.md` 明确引用的条款说明）。

---

## 三、附：Antigravity 5 小时额度与周额度官方规则说明

> 来源：`https://antigravity.google/docs/plans.md`、`https://antigravity.google/docs/cli/commands/usage.md`（核验日期：2026-12-04）

### 1. 各档位 5 小时额度与周额度机制

| 订阅档位 | 5 小时刷新额度 | 周额度（Weekly Rate Limits） | 说明 |
| :--- | :--- | :--- | :--- |
| **Google AI Ultra** | **最高、最充裕的基线额度**，每 **5 小时**刷新一次 | **最高周速率上限** | 可访问第三方模型 |
| **Google AI Pro** | **较高且充裕的基线额度**，每 **5 小时**刷新一次（**直到触及本周上限为止**） | **较高的周速率上限** | 当周额度先触顶时，即使 5 小时窗口到了也不会继续恢复到超出周上限 |
| **免费 / 非 Pro·Ultra** | 无 5 小时刷新机制 | **每周刷新一次**的基线额度与周上限 | — |

### 2. 消耗口径与超额机制（Overages）

- **按 Agent 实际工作量折算**：官方明确说明，额度消耗与 Agent 完成的**工作量（amount of work done）**相关——简单快速的提问消耗少、可发次数多；复杂多步任务或工具调用消耗更多额度。
- **AI Credit Overages（超额积分开关）**：Google AI Pro / Ultra 用户在某模型基线额度耗尽后，可在设置中控制 **AI Credit Overages**：
  - `Never`：不自动消耗付费 AI Credits，等待基线额度刷新；
  - `Always`：基线耗尽后自动按 Gemini Enterprise 标准消费计价扣除已购买/赠送的 AI Credits，待基线额度刷新后自动切回基线额度。

### 3. 如何查看自己当前的实时剩余额度

> 说明：Agent 无法直接读取你个人账号后台的实时剩余额度百分比（无面向 Agent 暴露的查额度工具，且不应探测未公开内部接口或读取认证凭据）。请通过以下官方入口查看：

1. **Antigravity App（桌面端）**：点击左下角 **Settings**，在 **Settings** 页面直接查看各模型的基线额度（Baseline Quota）使用进度。
2. **Antigravity CLI（`agy`，若后续安装）**：在交互界面中输入 `/usage`（或别名 `/quota`），即可打开 **Model Quotas** 面板并自动向后端刷新各模型当前剩余额度。
