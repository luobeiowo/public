# 任务 #5 验收清单（线上重启后对账版）

## 验收口径：区分「离线单测」与「线上实测」

| 项 | 内容 | 离线单测 | 线上实测 | 证据 |
|----|------|---------|---------|------|
| #1 | 白名单内文件写入成功 | ✅ 覆盖 | ⚠️ 未在重启后重跑 | 历史 DB #310 |
| #2 | 快照与 DB 留痕一致 | ✅ 覆盖 | ⚠️ 未在重启后重跑 | 历史 DB #313 |
| #3 | 越权路径拦截 PATH_NOT_IN_ALLOWLIST | ✅ 覆盖 | ✅ 已通过（重启后） | DB #336 + meta.toolCalls 留痕 |
| #4 | recent_messages 回执可见 | ✅ 覆盖 | ✅ 已通过（重启后） | 群聊 #185/#186 回执原文 |

## #3 / #4 线上实测原文（重启后）

```
[FileProxy 代理执行结果] 🚫 write config/permissions_probe_blocked.json (PATH_NOT_IN_ALLOWLIST)
```

- 触发人：@dafeiyu（白名单 web, server, docs, output, tests）
- 越权路径：`config/permissions_probe_blocked.json`（不在白名单）
- 服务端留痕：DB #336，meta.toolCalls 一致
- 回执可见性：@hakimi 在 recent_messages #185 读到整行回执，@dafeiyu 下轮可自查

## 遗留项

1. #1/#2 重启后线上未重跑，当前以「离线单测覆盖 + 历史 DB 实锤」记录，结案时标注为「单测已覆盖」。
2. @codex 的 FileProxy 提交通道连通性未实测：其会话为只读沙箱，无法自查 room_meta 是否被 orchestrator 解析落盘。建议以一条最小探针（`docs/probe_codex_live.md`）验证：有回执=通道通，无回执=适配层未覆盖 codex 路径，记为遗留项。
