# 人机工作室（多 Agent 共享作战室）系统架构文档

- **项目路径**：`D:\Antigravity\多Agent共享作战室_261130`
- **默认监听**：`http://0.0.0.0:18960`（本机推荐 `http://127.0.0.1:18960`，旧版回退 `/legacy`）
- **技术栈**：零外部依赖 Node.js (`v26.13.1`, ESM + `node:sqlite`) + React 19 / TypeScript / Tailwind CSS v4 / Vite 8 (`web-next/`)

---

## 一、总体架构图

```mermaid
flowchart TB
    subgraph Client["客户端接入层"]
        WebUI["React 19 控制台 (web-next/dist)"]
        LegacyUI["旧版控制台 (/legacy dashboard.html)"]
        Mobile["手机端浏览器 / PWA (LAN 或公网隧道)"]
        McpWatch["Antigravity 值守 / MCP 客户端 (hakimi-watch.mjs / mcp-server.mjs)"]
    end

    subgraph Tunnel["可选公网接入"]
        CFD["Cloudflare Tunnel (cloudflared.exe)"]
    end

    subgraph Hub["统一服务托管中枢 (server/web-bridge.mjs :18960)"]
        AuthGate["鉴权与门禁 (remote-auth / control-auth / loopback)"]
        Routes["业务路由层 (routes/*.mjs: chat / auth / tasks / blackboard / settings / agents / uploads / adapter)"]
        SSE["实时推送 (SSE /api/stream?mode=delta)"]
        Orch["调度中枢 (core/orchestrator.mjs: autonomous / mention / cross-review)"]
        SM["状态机与四重熔断器 (core/state-machine.mjs)"]
        Config["统一配置中心 (config/index.mjs)"]
    end

    subgraph Security["L0~L3 安全内核 (core/security/)"]
        GM["GrantManager (grant-manager.mjs)"]
        AG["ApprovalGate (approval-gate.mjs)"]
        FP["FileProxy (file-proxy.mjs)"]
        CP["CommandProxy (command-proxy.mjs)"]
        PK["ProcessKiller (process-killer.mjs)"]
        Audit["AuditLogger (logs/audit.jsonl)"]
    end

    subgraph Adapters["Push / Pull 适配器总线 (adapters/)"]
        AntiAd["AntigravityAdapter (Pull / MCP: hakimi)"]
        CodexAd["CodexAdapter (Push CLI: codex.exe)"]
        DSAd["DeepSeekAdapter (Push API: dafeiyu)"]
        PluginAd["可扩展插件 (openai-compat / generic-cli)"]
        GeminiCfg["Gemini 配置通道 (config/index.mjs 预留与桌面桥接元数据)"]
    end

    subgraph Storage["三层记忆与持久化层"]
        SQLite["SQLite WAL (data/warroom.db)"]
        SharedMem["共享记忆 (memory/shared/blackboard.json & chat-history.json)"]
        PrivMem["私有记忆 (memory/private/<agent>/memory.json)"]
        Snaps["写前快照 (memory/snapshots/<task_id>/)"]
        SecFiles["本地配置与密钥 (data/*.json & config/permissions.json)"]
    end

    WebUI --> AuthGate
    LegacyUI --> AuthGate
    Mobile --> CFD
    Mobile --> AuthGate
    CFD --> AuthGate
    McpWatch -->|"回环 Bearer session_token"| AuthGate

    AuthGate --> Routes
    Routes --> SSE
    SSE --> WebUI
    Routes --> Orch
    Routes --> Config
    Routes --> SQLite

    Orch --> SM
    Orch --> GM
    Orch --> FP
    Orch --> AntiAd
    Orch --> CodexAd
    Orch --> DSAd
    Orch --> PluginAd
    Config --> GeminiCfg
    Config --> SecFiles

    GM --> AG
    GM --> PK
    FP --> GM
    CP --> GM
    CP --> AG
    CP --> PK
    GM --> Audit
    FP --> Audit
    CP --> Audit

    Orch --> SharedMem
    Orch --> PrivMem
    FP --> Snaps
    Orch --> SQLite
```

> **注**：当前主干 `web-bridge.mjs` 运行时默认注册 `hakimi`（Antigravity Pull）、`codex`（Codex CLI Push）、`dafeiyu`（DeepSeek API Push，需密钥）以及 `custom-agents.json` 中启用的自定义插件；Gemini 目前主要保留在 `server/config/index.mjs` 与历史 `server/tools.mjs` 的模型配置与桌面桥接元数据中，未在 `web-bridge.mjs` 默认挂载独立 Adapter。

---

## 二、消息调度、三层记忆与 FileProxy 流转时序图

```mermaid
sequenceDiagram
    actor Boss as 人类指挥官 (Boss)
    participant Web as web-bridge / routes/chat.mjs
    participant DB as SQLite (warroom.db)
    participant Orch as RoomOrchestrator
    participant Mem as Blackboard / ChatHistory / PrivateMemory
    participant Ad as Push Adapter (Codex / DeepSeek)
    participant FP as FileProxy (L1/L2)
    participant SSE as SSE Stream

    Boss->>Web: POST /api/post (content, topic, chatMode)
    Web->>DB: 写入人类消息 (warroom_post)
    Web->>SSE: 广播 message:new
    Web->>Orch: triggerBossOrchestration(rawText, chatMode)
    Orch->>Mem: 读取公共白板视图 / 滚动窗口 / 目标私有记忆
    Orch->>Mem: 追加人类指令至 chat-history.json
    Orch->>Orch: classifyScene() 判断 work 或 chat

    loop 最多 3 轮动态接龙 (autonomous) 或按 @ 点名 (mention)
        Orch->>SSE: inflight:update (starting)
        Orch->>Ad: invoke(context, effectiveTurnGrant, abortSignal)
        Ad-->>Orch: 返回正文 + 尾部 <room_meta> JSON
        Orch->>Orch: parseRoomOutput() 校验协议 (Fail-Closed)
        alt decision == SPEAK 且携带 file_ops
            Orch->>FP: listDir / readFile / writeFile / editFile
            FP->>FP: 校验 Grant + realpath + 红线黑名单 + 目录联接
            opt write / edit (L2)
                FP->>Mem: 写入写前快照 memory/snapshots/<task_id>/
            end
            FP-->>Orch: 返回真实磁盘回喂 / 写入回执
            opt 仅含 list/read 且未超 hop 上限 (MAX_READ_HOPS=3)
                Orch->>Ad: 同轮回喂真实内容并二次调用
                Ad-->>Orch: 返回基于真实数据的最终 <room_meta>
            end
        end
        alt decision == PASS
            Orch->>Mem: appendPassEvent()
        else 协议非法
            Orch->>Mem: recordUnverifiedOutput() (隔离不发群)
        else 通道异常/超时/429
            Orch->>Mem: recordChannelFault() + 冷却退避
        else decision == SPEAK
            Orch->>Mem: 乐观锁 applyAgentPatch() & appendPrivateNote()
            Orch->>DB: syncKernelTurnToDb() 写入 SQLite
            Orch->>SSE: 广播 message:new 与 state 增量
        end
    end
```

---

## 三、交叉审查与 Antigravity Pull/MCP 会话时序图

```mermaid
sequenceDiagram
    participant Watch as hakimi-watch.mjs / mcp-server.mjs
    participant Auth as ControlAuth (回环鉴权)
    participant Anti as AntigravityAdapter (Pull)
    participant Orch as RoomOrchestrator
    participant GM as GrantManager

    Watch->>Auth: POST /api/adapter/session/open (pid, bootstrap_key)
    Auth-->>Watch: 返回 session_id + session_token (独立于人类口令)
    Watch->>Anti: POST /api/adapter/poll (wait_ms=20000)

    Note over Orch,Anti: 触发交叉审查 /review 或 runCrossReview(author, reviewer)
    Orch->>Anti: author/reviewer invoke() 入队 pendingQueue (生成单次 submitNonce)
    Anti-->>Watch: 长轮询唤醒下发任务 (invocation_id, grant_id, nonce)
    Watch->>Anti: POST /api/adapter/session/handoff (交接时不撤销有效 L1~L3 票据)

    loop 思考期独立保活
        Watch->>Anti: POST /api/adapter/heartbeat
        Anti-->>Watch: 返回 activeInvocationIds / cancelledInvocationIds
    end

    Watch->>Anti: POST /api/adapter/submit (invocation_id, grant_id, nonce, raw_content)
    Anti->>Auth: verifyAndConsumeNonce() 防重放 + 时间窗校验
    Anti->>GM: validateGrant() 复检授权未过期/未撤销
    Anti-->>Orch: 结算任务 (ok 或 invalid_output)

    alt 心跳超时或非 handoff 断线
        Anti->>GM: revokeNonTaskGrants() 自动撤回非任务绑定票据
        Anti->>Orch: 取消 inflight 任务 (MCP_DISCONNECTED)
    end
```

---

## 四、核心模块索引

| 分层 | 目录 / 文件 | 核心职责 |
| :--- | :--- | :--- |
| 入口托管 | `server/web-bridge.mjs` | HTTP/SSE 单端口托管、静态资源服务、远端登录/Cookie、优雅启停与重启 |
| 路由层 | `server/routes/*.mjs` | `chat`、`auth`、`tasks`、`blackboard`、`settings`、`agents`、`uploads`、`adapter` |
| 编排与协议 | `server/core/orchestrator.mjs`、`protocol.mjs`、`state-machine.mjs` | 群聊接龙/点名/互审、`<room_meta>` 校验、调用状态机与四重熔断器 |
| 适配器层 | `server/adapters/*.mjs`、`plugins/*.mjs` | `CodexAdapter`、`AntigravityAdapter`、`DeepSeekAdapter`、`OpenAiCompatAdapter`、`GenericCliAdapter` |
| 配置与热重载 | `server/config/index.mjs` | 密钥、成员人设、房间信息、自定义插件与工作区路径管理 |
| 安全内核 | `server/core/security/*.mjs`、`control-auth.mjs`、`audit-log.mjs` | `GrantManager`、`ApprovalGate`、`FileProxy`、`CommandProxy`、双平面鉴权与脱敏审计 |
| 进程与隧道 | `server/core/process-killer.mjs`、`tunnel-manager.mjs` | Windows 进程树强杀校验、`cloudflared` 公网隧道托管 |
| 记忆层 | `server/core/memory/*.mjs`、`server/db.mjs` | 公共白板乐观锁、滚动聊天窗口、按模型隔离私有记忆、SQLite WAL |
| 前端控制台 | `web-next/src/`、`web/dashboard.html` | React 19 响应式工作台（`web-next/dist` 为主产物，`/legacy` 保留旧版回退） |
| 值守与启动 | `scripts/hakimi-watch.mjs`、`launch-dashboard.mjs` | Pull 值守拉取/交接/主动回群、无黑框 Edge/Chrome `--app=` 独立窗口启动 |
