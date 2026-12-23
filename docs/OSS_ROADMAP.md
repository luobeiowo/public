# Human-AI Studio (多 Agent 共享作战室) 开源演进路线图

> 本文件追踪将「人机工作室」从个人本地工程演进为开箱即用开源项目的 6 大阶段。

## 阶段 1：地基打牢（本轮完成）
- [x] 新增根目录标准 `package.json`（声明 `engines.node >= 22.5.0`、MIT 协议与一键启停/构建/测试/体检命令）
- [x] 彻底清零 `scripts/oss-preflight.mjs` 扫描出的全部 **18 处运行时硬编码个人路径**（改为 `os.homedir()`、`process.execPath`、`PROJECT_ROOT` 与环境变量动态推导）
- [x] 补齐跨平台/可移植性自动化测试 `tests/oss-portability.test.mjs`
- [x] 同步更新 `docs/github-release-checklist.md`（确认密钥告警 `0`、运行时硬编码路径 `0`）并验证本机 `codex` 健康探测保持正常

## 阶段 2：成员与人设解耦
- [x] **阶段 2A（后端统一名册内核）**：新增 `server/services/roster-service.mjs`（`data/roster.json`）、中性模板 `config/roster.example.json`、`GET/POST/PATCH/DELETE /api/roster`、旧数据无损迁移与动态 `@` 别名/权限去硬编码
- [ ] **阶段 2B（前端名册与预设切换）**：在控制台设置页提供统一名册管理 UI 及一键导入中性模板（`planner` / `coder` / `reviewer`）
- [ ] 清理文档与默认配置中的个人昵称/特定工作流强耦合措辞

## 阶段 3：跨平台兼容
- [ ] 补齐 macOS / Linux 进程树回收实现（当前 `process-killer.mjs` 以 Windows `taskkill` 为主，Unix 需补 `SIGTERM`/`SIGKILL` 进程组回收）
- [ ] 完善跨平台 CLI 探测（Codex / DeepSeek / Cloudflared / Gemini）与统一启动脚本（`npm start`、`start.sh`）
- [ ] 在 `server/core/security/file-proxy.mjs` 与 `tests/` 中补全 Unix 符号链接边界回归用例

## 阶段 4：首次启动向导（Onboarding）与 Demo 模式
- [ ] 新增零 API Key 可体验的内置 Demo/Mock 适配器模式，让新用户 `git clone` 后 30 秒内跑通群聊接龙、白板冲突与 L0–L3 审批体验
- [ ] 首次打开控制台检测到未配置 `data/secrets.local.json` 时自动引导填写密钥、选定工作区并测试连通性
- [ ] 提供一键复制示例配置脚本（跨平台 Node.js 脚本）

## 阶段 5：仓库瘦身与开源门面
- [ ] 将个人历史验收报告与私人审计目录剥离至 `.gitignore`（或归档分支），保持主仓轻盈整洁
- [ ] 制作高质量英文/中文架构图、逃生舱流程图与控制台实际截图放入 `docs/assets/`
- [ ] 补齐 `CONTRIBUTING.md`、`SECURITY.md` 与 GitHub Issue/PR 模板

## 阶段 6：GitHub Actions 双系统 CI
- [ ] 新增 `.github/workflows/ci.yml`，在 `windows-latest` 与 `ubuntu-latest` 双系统自动执行：
  - `npm test`（Node.js 原生单测 + 压测）
  - `npm run lint:web && npm run build:web`
  - `npm run preflight`（开源防泄漏与零硬编码路径门禁）
- [ ] 配置 Release 自动打包与版本号标签规范
