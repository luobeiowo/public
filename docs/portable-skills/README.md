# 可移植跨工具技能包（Portable SKILL.md Bundles）

本目录包含 4 个标准 YAML Frontmatter 格式的 `SKILL.md` 技能目录包，可直接复制到 Codex CLI、Cursor、Claude Code、Gemini CLI 与 Antigravity 中复用：

| 技能目录 | 用途说明 |
| :--- | :--- |
| `warroom-review-bridge/` | 固化 `/r`（无损送审导出）、`/a`（先审后批）、`/g`（收发件箱执行回写）双模桥接协议与安全边界 |
| `warroom-security-guard/` | 固化 L0–L3 动态权限、红线路径与密钥保护、Windows 原子写重试与守护进程防误杀护栏 |
| `warroom-escape-hatch/` | 固化 Antigravity 断连/限流时的逃生舱切换、健康检查、本地测试与平滑重启 SOP |
| `academic-eoh-workflow/` | 固化智能优化方向 `IEEEtran` 双栏论文四遍编译体检、消融可复现规范、符号/伪代码一致性与严苛审稿清单 |

> 以上 4 个技能目录已同步镜像至工作区 `D:\Antigravity\.agents\skills\`（原有 `g/SKILL.md` 保持原状未作修改）。

## Windows PowerShell 一键导入示例

```powershell
$src = "D:\Antigravity\多Agent共享作战室_261130\docs\portable-skills"
$skills = @("warroom-review-bridge", "warroom-security-guard", "warroom-escape-hatch", "academic-eoh-workflow")

# 1) 导入到当前工作区 Antigravity / 通用 .agents/skills
$dstWorkspace = "D:\Antigravity\.agents\skills"
foreach ($s in $skills) {
  Copy-Item -Path (Join-Path $src $s) -Destination $dstWorkspace -Recurse -Force
}

# 2) 导入到 Codex CLI (~/.codex/skills)
$dstCodex = Join-Path $env:USERPROFILE ".codex\skills"
New-Item -ItemType Directory -Force -Path $dstCodex | Out-Null
foreach ($s in $skills) {
  Copy-Item -Path (Join-Path $src $s) -Destination $dstCodex -Recurse -Force
}

# 3) 导入到 Claude Code (~/.claude/skills)
$dstClaude = Join-Path $env:USERPROFILE ".claude\skills"
New-Item -ItemType Directory -Force -Path $dstClaude | Out-Null
foreach ($s in $skills) {
  Copy-Item -Path (Join-Path $src $s) -Destination $dstClaude -Recurse -Force
}

# 4) 导入到 Cursor / 任意项目目录 (<project>\.cursor\skills 或 <project>\.agents\skills)
# 将 $dstTarget 替换为目标项目路径即可
$dstTarget = "D:\YourProject\.agents\skills"
New-Item -ItemType Directory -Force -Path $dstTarget | Out-Null
foreach ($s in $skills) {
  Copy-Item -Path (Join-Path $src $s) -Destination $dstTarget -Recurse -Force
}
```
