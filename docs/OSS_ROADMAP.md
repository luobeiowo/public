# Human-AI Studio (多 Agent 共享作战室) 开源演进路线图

> 本文件追踪将「人机工作室」从个人本地工程演进为开箱即用开源项目的 6 大阶段。

## 阶段 1：地基打牢（本轮完成）
- [x] 新增根目录标准 `package.json`（声明 `engines.node >= 22.5.0`、MIT 协议与一键启停/构建/测试/体检命令）
- [x] 彻底清零 `scripts/oss-preflight.mjs` 扫描出的全部 **18 处运行时硬编码个人路径**（改为 `os.homedir()`、`process.execPath`、`PROJECT_ROOT` 与环境变量动态推导）
- [x] 补齐跨平台/可移植性自动化测试 `tests/oss-portability.test.mjs`
- [x] 同步更新 `docs/github-release-checklist.md`（确认密钥告警 `0`、运行时硬编码路径 `0`）并验证本机 `codex` 健康探测保持正常

## 阶段 2：成员与人设解耦（阶段 2A + 2B 已完成）
- [x] **阶段 2A（后端统一名册内核）**：新增 `server/services/roster-service.mjs`（`data/roster.json`）、中性模板 `config/roster.example.json`、`GET/POST/PATCH/DELETE /api/roster`、旧数据无损迁移与动态 `@` 别名/权限去硬编码
- [x] **阶段 2B（前端名册与预设切换）**：在控制台设置页 `web-next/src/components/RosterManagerSection.tsx` 提供统一名册管理 UI（增删改、启用切换、`@` 别名、权限上限 `L0–L3`、只写密钥输入与空名册一键导入中性模板 `planner` / `coder` / `reviewer`），并新增 `EscapeHatchCard.tsx` 逃生舱状态监测与热切换面板
- [ ] 清理文档与默认配置中的个人昵称/特定工作流强耦合措辞

## 阶段 3：跨平台兼容（已完成）
- [x] 补齐 macOS / Linux 进程树回收实现（`server/core/process-killer.mjs` 已支持 POSIX `ps -eo pid=,ppid=` BFS 与 `SIGTERM` → 优雅宽限 → `SIGKILL` 进程组回收及 `ESRCH` 幂等忽略）
- [x] 完善跨平台 CLI 探测（Codex / Cloudflared）与统一启动脚本（新增根目录 LF 行尾 `start.sh`，升级 `scripts/launch-dashboard.mjs` 同时支持 `win32` `cmd /c start`、`darwin` `open` 与 Linux `xdg-open`）
- [x] 在 `server/core/security/file-proxy.mjs` 加固悬空符号链接拦截并在 `tests/cross-platform.test.mjs` 补齐跨平台与符号链接边界回归用例

## 阶段 4：首次启动向导（Onboarding）与 Demo 模式（已完成）
- [x] 新增零 API Key 可体验的内置 Demo/Mock 适配器模式（`server/adapters/demo-adapter.mjs` 强制锁定 `L0` 沙箱、支持 `WARROOM_DEMO_MODE=1` 与 `/api/onboarding/demo` 一键体验）
- [x] 首次打开控制台检测到全新空环境时展示引导横幅（`web-next/src/components/OnboardingBanner.tsx`，支持 `sessionStorage` 稍后关闭；已配置环境 `onboarding.needsSetup === false` 零打扰）
- [x] 提供一键复制示例配置脚本（跨平台零依赖 `scripts/init-config.mjs` 及 `npm run init`，不覆盖已有配置）

## 阶段 5：仓库瘦身与开源门面（文档与模板已完成，仅余控制台截图待人工补齐）
- [x] 将个人历史验收报告与私人审计目录剥离至 `.gitignore`（保留本机文件不删除，清单已记录于 `docs/github-release-checklist.md`），保持主仓轻盈整洁
- [x] 在双语 `README.md` / `README.en.md` 补齐 Mermaid 系统架构图与逃生舱降级流程图，同步阶段 1–4 全部特性
- [ ] 人工截取真实控制台截图放入 `docs/assets/`（待主人手动补充，绝不伪造假图）
- [x] 补齐 `CONTRIBUTING.md`、`SECURITY.md` 与 `.github/` Issue/PR 社区模板

## 阶段 6：GitHub Actions 双系统 CI（已完成）
- [x] 新增 `.github/workflows/ci.yml`，在 `windows-latest` 与 `ubuntu-latest` 双系统（Node.js 22、`contents: read` 最小权限）自动执行：
  - `npm run preflight`（开源防泄漏与零硬编码路径门禁）
  - `npm test`（Node.js 原生单测 + 跨平台 + 压测）
  - `npm --prefix web-next ci && npm run lint:web && npm run build:web`
- [x] 新增 `.github/workflows/release.yml`（`v*.*.*` 标签触发，生成干净 `.tar.gz`/`.zip` 归档与 `SHA256SUMS.txt` 并自动生成 Release Notes）、`tests/ci-workflows.test.mjs` 静态校验单测及 SemVer 发版文档规范
