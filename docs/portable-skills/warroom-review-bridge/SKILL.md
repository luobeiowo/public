---
name: warroom-review-bridge
description: 固化人机工作室「/r 无损导出 -> /a 先审后批 -> /g 收发件箱执行回写」双模桥接协议与安全边界，可跨 Codex CLI、Cursor、Claude Code、Gemini 与 Antigravity 复用。
---

# 作战室双模桥接审查协议（warroom-review-bridge）

## 适用场景
- 需要把多 Agent 共享作战室的讨论无损交给外部强审查模型做终审。
- 需要在双窗口/双工具间通过本地文件收发件箱（`inbox.md` / `outbox.md` / `state.json`）交接任务。

## 标准三步闭环

1. **`/r`（作战室侧 · 无损导出送审包）**
   - `/r [聚焦提示]`：默认增量模式（首次取最近 40 条；后续取水位线前最多 10 条过渡窗 + 水位线后全部新增）。
   - `/r <N> [聚焦提示]`：指定最近 `N` 条消息（上限 200），忽略水位线。
   - `/r new [聚焦提示]`：新议题重置模式（不带过渡窗、不关联 `Previous-Review-ID`）。
   - 铁律：**零 LLM 依赖、原文零截断、零侵入 DB Schema**；自动过滤 `/r` 自身系统回执防套娃。
   - 产物：`output/review_inbox.md`、`output/review_history/review_*.md`、`output/review_state.json`。

2. **`/a`（审查侧 · 先审后批）**
   - 读取 `output/review_inbox.md` 与上一轮 `outbox.md`，逐条核对真实证据（代码行号、测试结果、日志）再给裁决。
   - 将可执行任务单写入 `D:\Antigravity\Gemini桥接工具_20261222\inbox.md`，同步将 `state.json` 设为 `status: "pending"`。
   - 未经确认不得在任务单中夹带越界删除、`git reset --hard` 或泄露密钥操作。

3. **`/g`（执行侧 · 安全执行与回写）**
   - 读取 `inbox.md` 与 `state.json`；若 `status` 已是 `done` 且无新内容，先向用户确认。
   - 仅在 `Target-Project` 指定目录及约定范围内修改代码，完成后跑齐测试与健康核验。
   - 将 `Task-ID`、`Status`（`done`/`error`）、完成摘要、改动清单、实测结果与遗留问题写回 `outbox.md`，并更新 `state.json` 的 `status` 与 `updated_at`。

## 安全红线
- 严禁读取打印或外传 `data/secrets.local.json`、`data/remote-auth.json`、`data/tunnel-config.json`、`data/runtime/*.key`。
- 测试一律使用隔离临时目录与临时 SQLite DB，不得污染正式 `data/warroom.db` 与 `output/`。
