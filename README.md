# 人机工作室（Human-AI Studio）

> 🌐 **[English README](./README.en.md)** | 开源协议：[MIT](./LICENSE) | 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md) | 安全政策：[SECURITY.md](./SECURITY.md) | 路线图：[OSS_ROADMAP.md](./docs/OSS_ROADMAP.md)

基于 **零外部依赖 Node.js（ESM + 原生 `node:sqlite` WAL）** 与 **React 19 / TypeScript / Tailwind CSS v4 / Vite 8** 构建的本地优先多 Agent 共享协作与编排控制台。

- **默认监听地址**：`http://0.0.0.0:18960`（本机推荐访问 `http://127.0.0.1:18960`，旧版应急回退 `/legacy`）
- **开源演进状态**：已完成全部 6 个阶段（零运行时硬编码路径、统一动态名册、三端跨平台兼容、首次启动向导与离线 Demo、开源门面与社区模板、GitHub Actions 双系统 CI 与自动发版打包；仅余 `docs/assets/` 真实控制台截图待人工补齐）

---

## 一、核心特性

- **统一动态团队名册（Unified Roster）**：基于 `data/roster.json` 与前端设置页 `RosterManagerSection` 自由增删改成员代号、职责、人设、`@` 别名、启用状态与权限上限（`L0–L3`）；支持空名册一键导入中性示例团队（`planner` / `coder` / `reviewer`）。
- **7 种内置驱动（含零 Key 离线 Demo）**：`antigravity`（Pull/MCP）、`codex`（CLI Push 沙箱）、`deepseek`（API Push）、`demo`（完全离线演示，强制硬锁 `L0`）、`openai-compat`（Qwen/Kimi/GLM/OpenRouter/Ollama）、`generic-cli`（仅限本机回环控制台配置）与 `failover`（自动降级包装器）。
- **多模式编排与防复读收敛**：支持 **自由群聊接龙（autonomous）**（含中文双字 Jaccard 复读折叠与单人独角戏早停）、**精准 `@` 点名（mention）**、**交叉互审流水线（cross-review）** 以及零 LLM 无损 `/r` 送审导出。
- **L0–L3 动态安全沙箱**：全员默认锁定 `L0` 纯文本提案；`L1` 受控白名单只读、`L2` 受控读写与写前快照回滚、`L3` SHA-256 参数指纹人类审批执行；全链拦截 `../`、符号链接（含悬空 symlink）与 Windows NTFS 目录联接逃逸。
- **防掉线逃生舱（Failover Escape-Hatch）**：前端 `EscapeHatchCard` 与 `GET/POST /api/escape-hatch` 实时展示主/备健康状态与冷却倒计时，支持 `auto` / `force-fallback` / `pinned:<provider>` 一键热切，无需重启（严禁在 `escape-hatch.json` 中写入任何密钥）。
- **首次启动向导（Onboarding）与三端跨平台**：纯全新空环境自动展示 `OnboardingBanner`（零 API Key 一键体验离线 Demo / 前往设置 / 命令行 `npm run init`）；提供跨平台 `start.sh`（Linux/macOS）、`scripts/launch-dashboard.mjs`（Windows/macOS/Linux）及 POSIX `SIGTERM → SIGKILL` 进程树回收。
- **便携 `SKILL.md` 技能包**：[docs/portable-skills/README.md](./docs/portable-skills/README.md) 提供可直接复用的跨工具协作与安全规范技能包。

---

## 二、系统架构与逃生舱流程

### 系统架构图

```mermaid
flowchart TB
  UI["Web 控制台 (web: React 19 + Vite 8)"] -->|"HTTP REST / SSE 增量流"| Bridge["统一服务入口 (server/web-bridge.mjs :18960)"]
  Bridge --> Auth["控制面双平面鉴权 (人类控制台 vs MCP 会话)"]
  Bridge --> Orch["编排内核 (server/core/orchestrator.mjs)"]
  Orch --> Roster["统一动态名册 (data/roster.json · 7 种驱动)"]
  Orch --> EH["防掉线逃生舱 (FailoverAdapter · escape-hatch.json)"]
  Orch --> Sec["L0–L3 安全内核 (GrantManager / ApprovalGate / FileProxy / CommandProxy)"]
  Orch --> Mem["三层记忆 (白板乐观锁 / 滚动群聊 / 隔离私有记忆)"]
  Bridge --> DB["SQLite WAL 持久化 (node:sqlite · busy_timeout)"]
  Sec --> Snap["写前快照与审计 (memory/snapshots · logs/audit.jsonl)"]
```

### 逃生舱降级流程图

```mermaid
flowchart LR
  Req["调度请求 (Orchestrator)"] --> Policy{"策略模式 (data/escape-hatch.json)"}
  Policy -->|"auto"| Primary["主后端 (Primary: antigravity Pull)"]
  Policy -->|"force-fallback"| FB1["备用 1 (codex CLI)"]
  Policy -->|"pinned:{provider}"| Pin["锁定指定后端 (不自动降级)"]
  Primary -->|"成功"| Done["校验 room_meta 并发布"]
  Primary -->|"断连 / 超时 / 401 / 403 / 429 / 5xx"| Cool["写入冷却期并自动降级"]
  Cool --> FB1
  FB1 -->|"可用"| Done
  FB1 -->|"异常"| FB2["备用 2 (deepseek API)"]
  FB2 -->|"可用"| Done
  FB2 -->|"异常"| FB3["备用 3 (openai-compat)"]
  FB3 -->|"可用"| Done
  FB3 -->|"全部不可用"| Fail["Fail-Closed 透明告警 (不静默发布)"]
```

---

## 三、目录结构

```text
human-ai-studio/
├── server/                        # 后端零依赖 HTTP/SSE 服务与安全内核
│   ├── web-bridge.mjs             # 主服务入口、鉴权、SSE 广播与静态托管
│   ├── db.mjs                     # SQLite WAL 连接与 busy 重试封装
│   ├── mcp-server.mjs             # MCP Server 薄代理入口
│   ├── config/                    # 统一配置中心与原子热重载
│   ├── routes/                    # REST 路由（agents/auth/blackboard/chat/escape-hatch/onboarding/settings/tasks/uploads/adapter）
│   ├── core/                      # orchestrator、protocol、process-killer、io-lock、tunnel-manager、memory/、security/
│   ├── adapters/                  # antigravity/codex/deepseek/demo/failover 与 plugins/（openai-compat/generic-cli）
│   └── services/                  # roster-service、escape-hatch、review-export、session-summary
├── web/                           # ★ 统一前端目录（React 19 + TypeScript + Tailwind v4 + Vite 8）
│   └── legacy/dashboard.html      # 旧版应急回退单文件控制台（/legacy）
├── scripts/                       # init-config.mjs、launch-dashboard.mjs、oss-preflight.mjs、hakimi-watch.mjs 等
├── config/                        # 脱敏示例模板（secrets/escape-hatch/roster .example.json）
├── docs/                          # OSS_ROADMAP.md、github-release-checklist.md 与 portable-skills/
├── .github/                       # Issue 与 PR 社区模板
├── tests/                         # Node.js 原生单元 / E2E / 并发压测 / 跨平台回归测试
├── start.sh                       # Linux / macOS 一键启动脚本（LF 行尾，Node >= 22 校验）
├── CONTRIBUTING.md                # 贡献指南
└── SECURITY.md                    # 安全模型与漏洞私密报告政策
```

> 本地运行态目录 `data/`、`memory/`、`logs/`、`output/` 以及私人历史审计报告均已通过 `.gitignore` 隔离，绝不进入公开仓库。

---

## 四、快速开始（跨平台）

环境要求：**Node.js `>= 22.5.0`**

```bash
# 1. 一键生成本地示例配置（幂等，绝不覆盖已有文件）
npm run init
# 如需同时初始化中性示例团队（planner / coder / reviewer）：
node scripts/init-config.mjs --with-demo-roster

# 2. 构建主力前端
npm run build:web

# 3. 启动服务（Windows / 通用）
npm start
# 或在 Linux / macOS 一键启动（缺失 dist 时自动构建前端）：
bash start.sh

# 可选：零 API Key 离线体验 Demo 模式（纯内存隔离、固定锁定 L0 沙箱，不创建/修改真实数据库与配置）
WARROOM_DEMO_MODE=1 npm start
```

打开浏览器访问 `http://127.0.0.1:18960`。

- 全新空环境首次打开时，顶部会自动显示 **Onboarding 引导横幅**（已配置密钥或团队名册的用户完全零打扰）。
- **离线 Demo 内存隔离**：界面一键进入离线 Demo 时在独立内存环境运行（退出后演示消息与白板自动丢弃，不污染真实消息/白板/授权）；使用 `WARROOM_DEMO_MODE=1` 强制演示启动时不会初始化真实 `warroom.db` / `roster.json` / `secrets.local.json` / `memory/`，如需返回正式环境请取消该环境变量后重启服务。
- 真实 API Key 仅填写在 `data/secrets.local.json`（POSIX 自动设 `0o600`）；也可直接在设置页的密码框写入（留空不覆盖、不存 `localStorage`）。

---

## 五、测试与开源发布前体检

```bash
# Node.js 全量单元 / 集成 / 跨平台 / 并发压测
npm test

# 前端 ESLint + TypeScript + Vite 构建
npm run lint:web && npm run build:web

# 只读密钥与硬编码个人路径门禁（严格模式退出码 0）
npm run preflight
```

- **双系统 CI**：[`.github/workflows/ci.yml`](./.github/workflows/ci.yml) 在 `windows-latest` 与 `ubuntu-latest`（Node.js 22）自动执行以上三道门禁。
- **SemVer 自动发版**：推送 `v*.*.*` 标签（例如 `git tag v0.1.0 && git push origin v0.1.0`）将触发 [`.github/workflows/release.yml`](./.github/workflows/release.yml)，自动构建干净归档包（`.tar.gz` / `.zip`）、生成 `SHA256SUMS.txt` 并发布 GitHub Release。

---

## 六、关联文档与社区导航

- 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)
- 安全政策：[SECURITY.md](./SECURITY.md)
- 开源演进路线图：[docs/OSS_ROADMAP.md](./docs/OSS_ROADMAP.md)
- GitHub 发布前体检清单：[docs/github-release-checklist.md](./docs/github-release-checklist.md)
- 便携 `SKILL.md` 技能包：[docs/portable-skills/README.md](./docs/portable-skills/README.md)
- 开源许可证：[MIT License](./LICENSE)
