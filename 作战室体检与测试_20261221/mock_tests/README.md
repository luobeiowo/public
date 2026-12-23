# 异常场景 Mock 回归测试套件（`mock_tests/`）

本测试套件基于 Python 标准库 **`unittest`**（当前主机 Python `3.14.2` 未安装 `pytest`，严格遵循不自动安装依赖约束）与只读 Node.js ESM 隔离沙箱 [node_harness.py](file:///D:/Antigravity/多Agent共享作战室_261130/作战室体检与测试_20261221/mock_tests/node_harness.py) 构建。

## 一、隔离与打桩说明

- **零污染机制**：每条用例都在独立的 `tempfile.TemporaryDirectory(prefix="warroom_audit_")` 内运行，通过 `file:///` 动态只读导入项目 ESM 模块，并显式注入 `configPath`、`filePath`、`snapshotRoot`、`secretsPath`、`remoteAuthPath`、`dbPath`、`outputDir` 等隔离路径，规避 [audit_report.md](file:///D:/Antigravity/多Agent共享作战室_261130/作战室体检与测试_20261221/audit_report.md) 中记录的 F-03 参数错配污染。
- **结构限制与打桩边界**：主干项目为 Node.js ESM（无 Python 业务包），因此采用 Python `unittest` 通过 stdin JSON 调用 `D:\nodejs\node.exe --input-type=module --eval`，并对外部副作用做可控打桩：
  - `CodexAdapter`：注入模拟 `spawnFn` 与 `killTreeFn`（避免启动真实 `codex.exe` 或消耗配额）；
  - `DeepSeekAdapter`：注入模拟 `requestFn`（避免外网请求与读取真实 API Key）；
  - `GrantManager`：注入模拟 `killTreeFn`  spy 记录是否触发子进程强杀；
  - `createWarroomServer`（F-08 复现）：全量显式注入隔离依赖并传入 `adapters: []`，且不绑定公网端口。

## 二、运行命令

```powershell
Set-Location "D:\Antigravity\多Agent共享作战室_261130\作战室体检与测试_20261221"
python -m unittest discover -s mock_tests -t . -v
```

## 三、修复前后对比实测结果（2026-12-21）

- **修复前基线**：`14` 条用例，耗时 `3.758s` → `7 PASS / 7 FAIL`（7 条缺陷回归用例全部精确复现隐患）。
- **修复后回归**：`14` 条用例，耗时 `5.839s` → **`14 PASS / 0 FAIL`（100% 全绿）**。

| 测试文件 | 用例名 | 类型 | 修复前 | 修复后 | 关联隐患 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `test_01_subprocess_crash.py` | `test_codex_mid_stream_crash_fails_closed_and_cleans_up` | 防线验证 | PASS | **PASS** | — |
| `test_01_subprocess_crash.py` | `test_codex_mid_stream_crash_preserves_exit_error_code_regression` | 缺陷回归 | FAIL | **PASS** | **F-14**（`finish()` 保留 `CODEX_EXIT_ERROR`） |
| `test_02_api_timeout_and_429.py` | `test_deepseek_timeout_transitions_to_timed_out_and_blocks_publish` | 防线验证 | PASS | **PASS** | — |
| `test_02_api_timeout_and_429.py` | `test_deepseek_429_fails_closed_without_polluting_chat` | 防线验证 | PASS | **PASS** | —（兼容 `API_RATE_LIMITED` / `API_HTTP_ERROR`） |
| `test_02_api_timeout_and_429.py` | `test_deepseek_429_retries_or_surfaces_rate_limit_code_regression` | 缺陷回归 | FAIL | **PASS** | **F-16**（429 退避重试 + `API_RATE_LIMITED`） |
| `test_03_config_hot_reload_corruption.py` | `test_corrupt_secrets_json_load_does_not_throw_process_crash` | 防线验证 | PASS | **PASS** | — |
| `test_03_config_hot_reload_corruption.py` | `test_corrupt_secrets_json_hot_reload_preserves_existing_keys_regression` | 缺陷回归 | FAIL | **PASS** | **F-07**（原子写 + LKG 回滚/拒绝覆盖） |
| `test_03_config_hot_reload_corruption.py` | `test_remote_auth_corrupt_json_fail_closed_regression` | 缺陷回归 | FAIL | **PASS** | **F-08**（损坏备份并强制 `enabled=false`） |
| `test_04_private_memory_isolation.py` | `test_private_memory_blocks_cross_agent_read_write_and_persona` | 防线验证 | PASS | **PASS** | — |
| `test_04_private_memory_isolation.py` | `test_private_memory_blocks_path_traversal_and_invalid_ids` | 防线验证 | PASS | **PASS** | — |
| `test_04_private_memory_isolation.py` | `test_chat_history_dm_isolation_on_unfiltered_read_regression` | 缺陷回归 | FAIL | **PASS** | **F-11**（默认过滤 `dm:*` 与 `note:self`） |
| `test_05_dynamic_permission_tightening.py` | `test_explicit_revoke_immediately_blocks_file_proxy_and_kills_process` | 防线验证 | PASS | **PASS** | — |
| `test_05_dynamic_permission_tightening.py` | `test_tightening_max_grant_level_immediately_invalidates_existing_grant_regression` | 缺陷回归 | FAIL | **PASS** | **F-20**（`validateGrant` 与 PATCH 均即时失效旧票） |
| `test_05_dynamic_permission_tightening.py` | `test_grant_expiry_kills_active_child_process_regression` | 缺陷回归 | FAIL | **PASS** | **F-02**（TTL 过期立即强杀绑定 PID） |

> 同时已复跑仓库主测试套件 `D:\nodejs\node.exe --test tests/*.test.mjs`：**71 / 71 PASS**（耗时 `7.55s`，0 失败 0 跳过）。
