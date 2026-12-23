# 人机工作室（多 Agent 作战室）防掉线逃生舱与离线排错手册

> **适用场景**：Antigravity MCP 断连、额度耗尽、无在线助手时，纯本地 30 秒内切换到 Codex CLI / DeepSeek / OpenAI 兼容 API，并快速排查常见故障。  
> **安全铁律**：严禁将真实 API Key 写入 `data/escape-hatch.json` 或本文档；密钥一律仅存放在 `data/secrets.local.json`。

---

## 1. 30 秒逃生切换指南

### 方式 A：PowerShell 热切换 API（推荐，无需重启服务）

```powershell
# 1) 查看当前逃生舱模式、冷却状态与主备健康快照
Invoke-RestMethod -Uri "http://127.0.0.1:18960/api/escape-hatch" | ConvertTo-Json -Depth 6

# 2) 一键跳过 Antigravity，走首个健康备用适配器 (codex -> deepseek -> openai-compat)
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:18960/api/escape-hatch" `
  -ContentType "application/json" -Body '{"mode":"force-fallback"}' | ConvertTo-Json -Depth 6

# 3) 锁定指定备用后端（三选一）
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:18960/api/escape-hatch" `
  -ContentType "application/json" -Body '{"mode":"pinned:codex"}'
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:18960/api/escape-hatch" `
  -ContentType "application/json" -Body '{"mode":"pinned:deepseek"}'
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:18960/api/escape-hatch" `
  -ContentType "application/json" -Body '{"mode":"pinned:openai-compat"}'

# 4) 恢复自动故障转移（Antigravity 恢复在线后会自动切回主控）
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:18960/api/escape-hatch" `
  -ContentType "application/json" -Body '{"mode":"auto"}'
```

### 方式 B：直接编辑配置文件（UI 打不开时适用，自动 mtime 热重载）

文件路径：`D:\Antigravity\多Agent共享作战室_261130\data\escape-hatch.json`

```json
{
  "mode": "force-fallback",
  "pinnedProvider": "",
  "fallbackOrder": ["codex", "deepseek", "openai-compat"],
  "cooldownMs": 60000
}
```

- `mode`: `"auto"`（默认自动降级）、`"force-fallback"`（跳过主控）、`"pinned"`（配合 `pinnedProvider` 锁定单一后端）。
- `cooldownMs`: 主适配器掉线/限流后的冷却毫秒数（`0~3600000`），避免每次发消息都卡顿等待超时。
- 若误写入 `apiKey` / `secret` / `token` 等密钥字段，服务会直接以 `SECRETS_FORBIDDEN_IN_ESCAPE_HATCH` 拒绝加载。

---

## 2. 备用后端配置模板（仅占位符，严禁填真实密钥到文档）

### `data/secrets.local.json` 字段说明

```json
{
  "deepseekApiKey": "<YOUR_DEEPSEEK_API_KEY>",
  "deepseekModel": "deepseek-chat",
  "geminiApiKey": "<OPTIONAL_GEMINI_API_KEY>",
  "httpProxy": "http://127.0.0.1:7890",
  "httpsProxy": "http://127.0.0.1:7890",
  "noProxy": "127.0.0.1,localhost,api.deepseek.com"
}
```

### `data/custom-agents.json` 中 OpenAI 兼容备用模板（如 Ollama / vLLM / OpenRouter）

```json
[
  {
    "id": "local-compat",
    "displayName": "Local Compat",
    "type": "openai-compat",
    "enabled": true,
    "baseUrl": "http://127.0.0.1:11434/v1",
    "model": "qwen2.5:14b",
    "apiKey": ""
  }
]
```

### 代理与直连注意事项（`DEFAULT_NO_PROXY`）
- 默认免代理清单：`127.0.0.1,localhost,api.deepseek.com`。
- **DeepSeek 官方 API** 建议直连（保留 `api.deepseek.com` 在 `noProxy` 中），避免被本地代理抖动误杀。
- **Codex CLI** 仅在 `secrets.local.json` 显式配置了 `httpProxy` / `httpsProxy` 时才注入代理环境变量；若 CLI 报错网络不可达，先核查代理端口是否存活。
- 本机回环接口（`127.0.0.1:18960`、本地 Ollama）严禁走代理。

---

## 3. 高频故障排错表

| 故障现象 | 常见根因 | 诊断命令 | 处理方法 |
| :--- | :--- | :--- | :--- |
| 无法打开 `127.0.0.1:18960` 或启动报 `EADDRINUSE` | 旧 `web-bridge.mjs` 僵尸进程占用端口 | `Get-NetTCPConnection -LocalPort 18960 -State Listen \| Select-Object OwningProcess` | 仅确认进程为 `web-bridge.mjs` 后执行 `POST /api/shutdown` 或重启；**勿误杀** `hakimi-watch.mjs` / `mcp-server.mjs` |
| `SQLITE_BUSY` / `database is locked` | 并发写入或外部工具长期持有 `warroom.db` 写锁 | 检查是否打开了 DB Browser 等独占工具 | 关闭外部 SQLite 查看器；服务已启用 `WAL` + `busy_timeout=10000` + 6 次退避重试 |
| Windows `EPERM` / `EBUSY` 文件锁或残留 `.tmp.*` | 杀毒软件扫描或高并发重命名撞车 | `Get-ChildItem data,config,memory -Recurse -Filter "*.tmp.*"` | 服务已内置 6 次原子写重试；确认无写入后仅清理孤儿 `*.tmp.*`（勿删 `.corrupt.*` 前先备份排查） |
| Codex CLI 超时 / 流式输出中断 | 网络代理异常、CLI 登录态过期或输出格式异常 | 查看 `logs/codex-runner.log` 与 `GET /api/state` 的 `channel_faults` | 先将 `escape-hatch` 切至 `pinned:deepseek` 止血，再单独运行 `codex --version` 校验 CLI 与登录态 |
| `GRANT_EXPIRED` vs `GRANT_REVOKED` | 票据自然过期 vs 人工/安全策略撤销 | `GET /api/state` 查看 `kernel.grants` / `logs/audit.jsonl` | `GRANT_EXPIRED`：重新在授权中心发票（流水线只读票据默认 30 分钟）；`GRANT_REVOKED`：排查是否触发 `/revoke`、`/stop` 或上限收紧 |
| `/api/escape-hatch` 返回 `403` | 携带了 MCP 会话头 `X-Warroom-Session` 或跨站 `Origin` | 核查请求头与访问域名是否为 `127.0.0.1` / `localhost` | 逃生舱切换属人类控制台面，须从本机回环或已登录远端口令会话发起 |

---

## 4. 一键离线自检与平滑重启

```powershell
# 1) 环境与配置完整性只读自检
powershell -ExecutionPolicy Bypass -File "D:\Antigravity\多Agent共享作战室_261130\作战室体检与测试_20261221\preflight_check.ps1"

# 2) Node.js 全量单测与压测回归
Set-Location "D:\Antigravity\多Agent共享作战室_261130"
D:\nodejs\node.exe --test tests/*.test.mjs

# 3) Python 异常场景 Mock 回归
Set-Location "D:\Antigravity\多Agent共享作战室_261130\作战室体检与测试_20261221"
D:\python314\python.exe -m unittest discover -s mock_tests -t . -v

# 4) 平滑重启现网服务并校验双接口
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:18960/api/restart" -ContentType "application/json" -Body '{}'
Start-Sleep -Seconds 3
(Invoke-WebRequest -Uri "http://127.0.0.1:18960/api/state" -UseBasicParsing).StatusCode
(Invoke-WebRequest -Uri "http://127.0.0.1:18960/api/escape-hatch" -UseBasicParsing).StatusCode
```
