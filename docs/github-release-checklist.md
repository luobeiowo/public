# GitHub 开源发布前体检报告与保姆级发布清单

- **更新时间**：`2026-12-23 20:32 +08:00`（阶段 5 仓库瘦身与开源门面完成后复扫）
- **体检工具**：`scripts/oss-preflight.mjs`（纯 Node.js 只读扫描，零外部依赖）
- **实测命令**：`npm run preflight`（严格模式，退出码 `0`）

---

## 一、`oss-preflight.mjs` 最新扫描摘要

| 检查项 | 阶段 0 基线 | **阶段 1 复扫结果** | 结论 |
| :--- | :--- | :--- | :--- |
| 拟公开源码文件数 | `167` | **`171`** | 已跳过 `data/`、`memory/`、`logs/`、`output/`、`node_modules/`、`web-next/dist/`、`*.lnk`、`__pycache__/` 与二进制资产 |
| 高危真实密钥告警 | `0` | **`0`** | ✅ 严格模式退出码 `0`，未发现真实 API Key / Token / 私钥 / 真实手机号泄露 |
| 测试/占位符提及（非阻断） | `12` | `13` | 均位于 `tests/`、`mock_tests/`、`docs/` 示例占位符（如 `sk-123***cdef`、`sk-moc***-key`、`your-i***.com`） |
| **运行时代码硬编码个人路径** | `18` 处 | **`0` 处** | ✅ **已全部清零**（原 7 个文件已改用 `os.homedir()`、`process.execPath`、`PROJECT_ROOT` 与环境变量动态推导） |
| 文档与测试报告硬编码路径 | `414` 处（48 文件） | `427` 处（49 文件） | 将在路线图阶段 5（仓库瘦身）统一归档/脱敏 |

---

## 二、已清零的 18 处运行时硬编码路径台账

| 原文件路径与位置 | 改造方式 | 状态 |
| :--- | :--- | :--- |
| `server/adapters/codex-adapter.mjs`（`C:\Users\33864\...`） | 新增 `detectCodexBinary()`：`CODEX_CLI_PATH` → `PATH` → `os.homedir()` / `LOCALAPPDATA` 动态扫描 | ✅ 已清零 |
| `server/core/tunnel-manager.mjs`（`D:\cloudflared\...`） | `CLOUDFLARED_PATH` → `PATH` → 系统标准安装目录（兼容 Windows/macOS/Linux） | ✅ 已清零 |
| `server/db.mjs`（`D:\DSH\...`） | 改为 `process.env.DSH_CLI_PATH \|\| 'dsh'` | ✅ 已清零 |
| `server/tools.mjs`（`d:\Antigravity`） | 改为 `process.env.WARROOM_WORKSPACE_ROOT \|\| path.resolve(PROJECT_ROOT, '..')` | ✅ 已清零 |
| `scripts/launch-dashboard.mjs`（`D:\nodejs\node.exe`） | 改为 `process.execPath` | ✅ 已清零 |
| `scripts/launch-warroom.vbs`（`D:\nodejs\node.exe`） | 改为 `WARROOM_NODE_EXE` → `PATH` 检索 `node.exe` → 标准安装目录 → 失败弹窗提示 | ✅ 已清零 |
| `scripts/setup-agents.mjs`（12 处 `D:\nodejs` / `D:\DSH` / `d:\Antigravity`） | 改为 `process.execPath`、`DEFAULT_WORKSPACE_ROOT`、`process.env.DSH_CLI_PATH` 与 `PATH` 动态探测 | ✅ 已清零 |

---

## 三、`.gitignore` 隐私防泄漏核对表

- [x] `data/`（含 `warroom.db`、`secrets.local.json`、`remote-auth.json`、`escape-hatch.json`、`runtime/*.key`）
- [x] `memory/`（含 `shared/`、`private/`、`snapshots/`、`sandbox/`）
- [x] `logs/`、`*.log`（含 `audit.jsonl`、`codex-runner.log`、`web-bridge.log`）
- [x] `config/permissions.json`（仅保留脱敏模板 `config/secrets.example.json`、`config/escape-hatch.example.json`）
- [x] `output/`（防止 `review_inbox.md` 与 `review_history/` 中的私人聊天记录外泄）
- [x] `人机工作室.lnk`、`*.lnk`（防止 Windows 绝对路径快捷方式泄露）
- [x] `*.tmp`、`*.tmp.*`、`*.bak`、`*.corrupt.*`、`.DS_Store`、`Thumbs.db`
- [x] `__pycache__/`、`作战室体检与测试_20261221/`（仅本地保留，不删除任何文件）
- [x] `docs/` 下 38 份历史个人验收/复盘报告与旧配置草稿（见下节完整清单）
- [x] `node_modules/`、`web-next/node_modules/`、`web-next/dist/`
- [x] `.env`、`.env.*`、`*.key`、`*.pem`、`*.pfx`、`*.p12`

---

## 三（续）、已通过 `.gitignore` 隔离的本机历史私人文件清单（零删除）

> 以下文件与目录**均完整保留在本机磁盘**，仅写入 `.gitignore` 以避免进入公开 Git 仓库。已核验不影响 `npm test` 与本机 Python `mock_tests/` 运行。

- **本机审计与压测目录（1 个）**：
  - `作战室体检与测试_20261221/`（含 `audit_report.md`、`architecture.md`、`runbook.md`、`escape_hatch_runbook.md`、`preflight_check.ps1` 与 `mock_tests/`）
- **`docs/` 下历史个人验收/复盘文档（38 份）**：
  - 里程碑报告：`Milestone1A` / `Milestone1B` / `Milestone2` / `Milestone3` / `Milestone4` / `Milestone4B~4H` 共 12 份
  - 阶段验收报告：`阶段一` / `阶段二` / `阶段三` / `阶段四` 共 4 份
  - 本机结构/架构/复盘/专题报告：`Antigravity_CLI接入作战室合规与架构复核报告.md`、`README.md`、`Step0_现状盘点与改造切入点报告.md`、`WebNext_Vite前端结构优化报告_261215.md`、`acceptance_checklist_task5.md`、`dsh-headless-unlock.yml`、`dsh-warroom-patch.yml`、`task5_acceptance_checklist.md`、`上线前安全自检与动态工作区升级验收报告_261215.md`、`人机工作室_前后端结构全景与升级参考_261214.md`、`人机工作室_当前完整前后端架构与文件清单_261215.md`、`人机工作室_最新项目结构清单_261215.md`、`作战室拟人群聊与身份认知升级方案.md`、`作战室现状与对话简报_供Gemini参考.md`、`哈基米专用值守对话迁移与自动运行指南.md`、`四方作战室重构可行方案_互通协作与交叉审查.md`、`多模型与新成员扩展接入方案_261215.md`、`头像上传与右键编辑改造验收报告_261215.md`、`指挥室不AT不回复问题诊断报告.md`、`指挥室系统架构详细说明.md`、`指挥室联调问题总复盘与修复清单_261207.md`、`远端与手机适配验收报告_261215.md`
- **保留公开跟踪的 `docs/` 内容**：
  - `docs/OSS_ROADMAP.md`
  - `docs/github-release-checklist.md`
  - `docs/portable-skills/`（4 个标准跨工具 `SKILL.md` 技能包与 `README.md`）

> **后续演进**：阶段 1–5（除 `docs/assets/` 待人工补充真实控制台截图外）均已完成，下一阶段为阶段 6（GitHub Actions 双系统 CI），详见 [docs/OSS_ROADMAP.md](./OSS_ROADMAP.md)。

---

## 四、安装 Git 后从 `git init` 到首次 `git push` 保姆级命令清单

> 当前本机尚未安装 `git.exe`，以下按 Windows PowerShell 编写：

```powershell
# 1) 安装 Git（推荐 winget，安装后重开 PowerShell 终端）
winget install --id Git.Git -e --source winget

# 2) 配置提交身份（使用 GitHub noreply 邮箱防个人邮箱泄露）
git config --global user.name "YourGitHubName"
git config --global user.email "your-id+username@users.noreply.github.com"

# 3) 进入项目目录并再跑一次严格开源体检
Set-Location "<你的项目目录>"
npm run preflight

# 4) 初始化仓库并先用 git status 肉眼核对拟提交文件（确认无 data/、output/、*.lnk！）
git init -b main
git status --short

# 5) 暂存并完成首次提交
git add .
git diff --cached --stat
git commit -m "chore: initial open-source release of Human-AI Studio"

# 6) 在 GitHub 网页新建空仓库（不要勾选 README/LICENSE），然后绑定并推送
git remote add origin https://github.com/<YourUser>/<YourRepo>.git
git push -u origin main
```
