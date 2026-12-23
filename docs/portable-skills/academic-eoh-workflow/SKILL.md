---
name: academic-eoh-workflow
description: 智能优化方向 IEEEtran 双栏论文编译体检（build_and_check.ps1）、消融实验可复现规范、符号/伪代码一致性核对与严苛审稿清单。
---

# 智能优化与 EoH 论文工程工作流（academic-eoh-workflow）

## 适用场景
- 撰写或修订进化启发式 / LLM 辅助算法设计（EoH）方向 `IEEEtran` 双栏学术论文。
- 核对 LaTeX 编译告警、BibTeX 引用完整性、实验可复现性与审稿人挑刺点。

## 1. 四遍编译与日志体检
使用工程内建脚本（`D:\Antigravity\科技论文写作_EoH工程_20261221\scripts\build_and_check.ps1`）：
```powershell
powershell -ExecutionPolicy Bypass -File "D:\Antigravity\科技论文写作_EoH工程_20261221\scripts\build_and_check.ps1" -TexFile "main.tex" -FailOnWarning
```
- 脚本自动执行 `pdflatex -> bibtex -> pdflatex -> pdflatex`（设 `max_print_line=1000` 防折行漏检），审计：
  - Fatal Error（`^!` 或 `.tex/.sty/.cls/.bbl:<line>:`）
  - 缺失引用 / 未定义 `\ref` / 重复 `\label`
  - `Overfull \hbox` 与 `Overfull \vbox` 最大溢出磅值（pt）
  - BibTeX 警告与重复条目
- 交付前要求：0 编译错误、0 未定义引用/标签、关键双栏图表无严重 `Overfull \hbox`。

## 2. 消融实验与可复现规范
- **固定随机种子与预算**：每组对比/消融报告独立运行次数、随机种子集合、评估预算（FEs / 时间上限）及硬件/模型版本。
- **统计检验**：同时报告均值 ± 标准差（或中位数/IQR）与非参数显著性检验（如 Wilcoxon 符号秩检验 / Friedman + Holm 校正）。
- **单一变量消融**：每次仅移除或替换一个核心算子/提示词模块，禁止“多处同改”宣称单一模块收益。
- **代码与表格留痕**：结果表格应由原始 JSON/CSV 日志脚本自动生成，严禁手工誊写修改数字。

## 3. 符号与伪代码一致性核对
- 建立论文符号表：全文集合、标量、向量、超参数与目标函数方向（min/max）命名唯一且大小写/字体严格一致。
- 伪代码输入输出、循环终止条件、种群更新与精英保留步骤必须与实验源码逐行对应。
- 图表标题须自包含（不看正文即可理解指标、箭头方向 `↓/↑` 与加粗/下划线含义）。

## 4. 严苛审稿清单（投稿前自查）
- [ ] **动机与贡献**：摘要与引言明确说明现有方法瓶颈，每条贡献均可在实验章节找到直接证据。
- [ ] **公平性**：基线算法是否在同等评估预算、调参力度与算力条件下对比？是否说明超参数来源？
- [ ] **计算开销**：除解质量外，是否统计 LLM Token 成本、API 调用次数与墙钟运行时间？
- [ ] **边界与失败案例**：是否诚实讨论算法失效场景、对提示词/温度参数的敏感性及局限性？
- [ ] **格式合规**：参考文献格式统一、无虚构条目、无占位符（`TODO`/`TBD`/`XX`）残留。
