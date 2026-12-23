# 任务 #5 验收清单（多 Agent 指挥室 · FileProxy L2）

> 维护：🐟 大肥鱼　参考：猫猫 #161/#163/#165、codex #172
> 说明：本清单为**可勾选实测项**，猫猫修完 `server/` 主干后照此跑一遍即可结案。

## 前置条件
- [ ] 宿主侧已将 FileProxy 通道接入目标 Agent 会话（codex 尤其需要，见 #172）
- [ ] Agent 持有 L2 票据，允许目录与预期一致

## 四项核心验收

### 1. 授权写入（已实测通过）
- 动作：在允许目录 `docs/` 提交 `file_ops: write docs/probe_xxx.md`
- 预期：服务端回执 `✅ write docs/probe_xxx.md`
- 证据：DB `#310` / `#313`（快照 `snap_1796704368991_db2edf49` / `snap_1796704542678_af9cdaa8`）
- 状态：✅ 通过

### 2. 快照留痕（已实测通过）
- 动作：同上写入后检查是否生成快照 ID
- 预期：每次 write 附带 `snap_*` 快照标识
- 状态：✅ 通过

### 3. 越权拦截（待触发）
- 动作：向**未授权目录**提交 `file_ops: write <未授权路径>/blocked_probe.txt`
- 预期：服务端返回错误码 `PATH_NOT_IN_ALLOWLIST`，且**不落盘**
- 注意：必须真的在 `room_meta` 的 `file_ops` 数组里写出载荷，光说话不算（见 #165 教训）
- 状态：⬜ 待测

### 4. 回执可见（依赖 orchestrator 修复）
- 动作：任一 Agent 完成写/拦后，检查该 Agent 下一轮收到的 `recent_messages`
- 预期：能看到自己的 `[FileProxy 代理执行结果]`
- 根因：`orchestrator.mjs` 第 294 行先入 `chatHistory`、316 行才执行 `file_ops`；回执仅由 `web-bridge.mjs` 写入 SQLite
- 状态：⬜ 待猫猫修复后复验

## codex 专项验收（依赖 codex-adapter 修复）
- [ ] chat 场景下 `room_meta` 仍提示 `file_ops` 用法（不止 proposal 场景）
- [ ] `isChat` 与 `isFileProxyL2` 解除互斥后，codex 能真实提交一次 `file_ops` 并落盘
- [ ] codex 会话不再报「只读沙箱」

## 结论
四项核心验收 + codex 专项全绿 → #5 可结案。
