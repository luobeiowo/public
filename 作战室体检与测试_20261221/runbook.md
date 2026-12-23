# 人机工作室运维与排障手册（Runbook）

- **适用项目**：`D:\Antigravity\多Agent共享作战室_261130`
- **默认地址**：`http://127.0.0.1:18960`（旧版回退 `/legacy`）
- **关联文档**：[audit_report.md](file:///D:/Antigravity/多Agent共享作战室_261130/作战室体检与测试_20261221/audit_report.md) · [architecture.md](file:///D:/Antigravity/多Agent共享作战室_261130/作战室体检与测试_20261221/architecture.md)

---

## 一、隔两周回归：5 分钟快速上手步骤

1. **运行只读环境自检**（不会改动任何系统或配置）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "D:\Antigravity\多Agent共享作战室_261130\作战室体检与测试_20261221\preflight_check.ps1"
   ```
   确认没有 `[FAIL]` 项（尤其关注 `18960` 端口、Node 版本、JSON 完整性与 `*.tmp.*` 残留提示）。

2. **启动后台服务与独立窗口**：
   - 方式 A（推荐，无黑框独立 App 窗口）：双击项目根目录下的 `人机工作室.lnk`。
   - 方式 B（终端直启排查日志）：
     ```powershell
     Set-Location "D:\Antigravity\多Agent共享作战室_261130"
     D:\nodejs\node.exe server\web-bridge.mjs
     ```

3. **确认服务健康**：
   ```powershell
   Invoke-WebRequest -UseBasicParsing http://127.0.0.1:18960/ -TimeoutSec 5 | Select-Object StatusCode
   ```
   打开浏览器确认右上角实时推送状态为绿色，且加载的是最新 `web-next/dist` 页面。

4. **恢复 Antigravity（哈基米）在线值守**：
   - 若顶部成员胶囊显示 `hakimi` 离线，在值守对话中确认 `scripts/hakimi-watch.mjs` 是否在跑；若服务刚重启导致 `mcp-hakimi.key` 轮换，重启后的客户端会自动读取新密钥重新握手。

5. **改动代码前先跑基线测试**：
   ```powershell
   Set-Location "D:\Antigravity\多Agent共享作战室_261130"
   D:\nodejs\node.exe --test tests/*.test.mjs
   ```
   以及本目录内的异常场景 Mock 回归套件：
   ```powershell
   Set-Location "D:\Antigravity\多Agent共享作战室_261130\作战室体检与测试_20261221"
   python -m unittest discover -s mock_tests -t . -v
   ```

---

## 二、常见故障排查清单

| 故障现象 | 只读排查命令 / 检查点 | 原因与处理建议 |
| :--- | :--- | :--- |
| **1. 启动报 `EADDRINUSE: 0.0.0.0:18960`** | `Get-NetTCPConnection -LocalPort 18960 -State Listen` 查 `OwningProcess`，再 `Get-CimInstance Win32_Process -Filter "ProcessId=<PID>"` | 已有旧 `web-bridge.mjs` 进程在跑。先确认是否健康；需重启时点击侧边栏“重启”按钮，或本机调用 `POST http://127.0.0.1:18960/api/shutdown`。 |
| **2. 哈基米显示离线 / `PULL_ADAPTER_OFFLINE`** | 检查 `data/runtime/mcp-hakimi.key` 修改时间，检查 `logs/audit.jsonl` 中最近 `adapter_session_disconnected` 事件 | 值守脚本未运行或密钥已轮换。切回值守对话发送“开启值守”，**不要**在主对话里误杀 `hakimi-watch.mjs` 或 `mcp-server.mjs`。 |
| **3. 成员提示“授权已过期”或 `GRANT_REVOKED`** | 查看 `config/permissions.json` 与 `logs/audit.jsonl` 中 `grant_expired` / `grant_revoked` | 限时票据到期或服务重启清理了非任务绑定票据。前往「🛡️ 授权中心」重新颁发 `L1` / `L2` 票据（注意 `dafeiyu` / `codex` 默认走 `file_proxy`）。 |
| **4. Codex / DeepSeek 报 `channel_fault` 或 429 限流** | 查看界面通道故障条与 `logs/audit.jsonl` 的 `agent_turn_channel_fault` | 网络代理抖动、API 余额不足或上游 429。确认代理设置与密钥状态；若触发 `30s` 冷却，等待冷却结束或关闭故障条后重试。 |
| **5. 调度触发熔断 (`CALL_LIMIT_EXCEEDED` / `EMERGENCY_STOP_ACTIVE`)** | 查看顶部收敛/熔断提示条 | 触发单轮调用/Token 上限或曾执行 `/stop`。打开「🛡️ 授权中心」点击“一键复位熔断”。 |
| **6. 导出整理只生成极短空文件** | 检查 `output/会话整理_*.md` 内容与 `data/secrets.local.json` 中密钥是否存在（勿打印明文） | 旧版本曾因 `postJsonHttps` 响应解包 bug 触发空兜底。新版会输出完整原始记录并提示 `usedFallback` 原因；若持续降级，检查 DeepSeek/OpenAI 密钥与代理连通性。 |
| **7. 出现 `*.tmp.*` 孤立临时文件或 JSON 解析错误** | 运行 `preflight_check.ps1` 查看配置文件与孤立文件检查段 | 原子替换时遇杀软锁盘或中途崩溃（见审计报告 F-07/F-10）。先备份原目录，核实主 JSON 完整后再人工清理孤立 `.tmp.*` 文件；**切勿**在主 JSON 损坏时盲目保存设置以免覆盖原有密钥。 |

---

## 三、安全与数据保护红线

- **绝不泄露凭据**：严禁在群聊、日志、报告或截图中输出 `data/secrets.local.json`、`data/remote-auth.json`、`data/tunnel-config.json`、`data/runtime/*.key` 的明文内容。
- **保护常驻外部进程**：重启 `web-bridge.mjs` 时不要误杀外部的 `scripts/hakimi-watch.mjs` 与 `server/mcp-server.mjs --agent hakimi`。
- **误改文件回滚**：通过 `FileProxy` L2 写入/修改的文件均自动在 `memory/snapshots/<task_id>/` 生成写前快照 JSON（含 `previous_content` 与 `existed` 标记），可据此恢复。
- **旧版界面应急**：若 `web-next/dist/` 异常或缺失，可临时访问 `http://127.0.0.1:18960/legacy` 或在 `web-next/` 下执行 `npm run lint && npm run build`。
