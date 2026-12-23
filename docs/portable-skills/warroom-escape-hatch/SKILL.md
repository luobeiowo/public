---
name: warroom-escape-hatch
description: Antigravity 断连或额度耗尽时的逃生舱切换、主备健康检查、本地测试验收与服务平滑重启标准作业程序 (SOP)。
---

# 作战室逃生舱与离线运维 SOP（warroom-escape-hatch）

## 触发条件
- Antigravity MCP 会话断开（`NO_ACTIVE_SESSION` / `SESSION_DISCONNECTED`）。
- 遭遇配额耗尽、429 限流、401/403 鉴权失败或 5xx/超时导致主控无响应。

## 标准操作流程

1. **查看主备健康快照**
   ```powershell
   Invoke-RestMethod -Uri "http://127.0.0.1:18960/api/escape-hatch" | ConvertTo-Json -Depth 6
   ```
   关注字段：`config.mode`、`status.activeProvider`、`status.inCooldown`、`status.lastPrimaryError`、`health.fallbacks`。

2. **热切换备用模型（无需重启服务）**
   - 一键走首个健康备用链（默认 `codex -> deepseek -> openai-compat`）：
     ```powershell
     Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:18960/api/escape-hatch" `
       -ContentType "application/json" -Body '{"mode":"force-fallback"}'
     ```
   - 锁定指定后端：`pinned:codex` / `pinned:deepseek` / `pinned:openai-compat`。
   - 恢复自动降级与主控自动回切：`{"mode":"auto"}`。
   - 若控制台不可用，直接编辑 `data/escape-hatch.json`（自动 mtime 热重载，**禁止写入任何 API Key**）。

3. **变更后本地验证**
   ```powershell
   Set-Location "D:\Antigravity\多Agent共享作战室_261130"
   D:\nodejs\node.exe --test tests/*.test.mjs
   Set-Location "D:\Antigravity\多Agent共享作战室_261130\作战室体检与测试_20261221"
   D:\python314\python.exe -m unittest discover -s mock_tests -t . -v
   ```

4. **平滑重启与上线确认**
   ```powershell
   Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:18960/api/restart" -ContentType "application/json" -Body '{}'
   Start-Sleep -Seconds 3
   (Invoke-WebRequest -Uri "http://127.0.0.1:18960/api/state" -UseBasicParsing).StatusCode
   (Invoke-WebRequest -Uri "http://127.0.0.1:18960/api/escape-hatch" -UseBasicParsing).StatusCode
   ```
   两个接口均返回 HTTP `200` 且 `api/state` 含 `escapeHatch` 摘要即视为恢复正常。

5. **避坑提醒**
   - DeepSeek 官方 API 默认在 `noProxy` 中直连（`127.0.0.1,localhost,api.deepseek.com`）；Codex CLI 仅在显式配置代理时注入代理变量。
   - 勿杀 `scripts/hakimi-watch.mjs` / `server/mcp-server.mjs`。
