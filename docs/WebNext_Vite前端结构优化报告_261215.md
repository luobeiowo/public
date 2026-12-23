# WebNext（Vite + React 19 + TypeScript）前端结构优化报告

- **优化日期**：2026-12-15
- **涉及目录**：`d:\Antigravity\多Agent共享作战室_261130\web-next`
- **原则坚守**：页面排布、Tailwind 样式、色板与交互逻辑 100% 保持原样；未改动后端 `server/` 代码，未重启现网服务。

---

## 一、优化前诊断出的 6 项实际问题

1. **TypeScript 语法错误导致无法构建**：`src/types/warroom.ts` 第 120 行末尾多了一个冒号（`settings?: PublicSettings:`），`npm run build` 直接报错失败；且 `ApprovalCard` 缺少后端实际返回的 `action_type`、`command`、`target_path` 等字段。
2. **ESLint 报错（React 19 规则）**：`App.tsx` 与 `BlackboardPanel.tsx` 在 `useEffect` 内同步调用 `setState`，触发 `react-hooks/set-state-in-effect` 报错；且 `BlackboardPanel` 的目标输入框会在 3 秒 SSE/轮询刷新时被冲掉。
3. **切 Tab 丢失聊天状态**：`App.tsx` 之前用条件渲染切换右侧页面，每次切到授权/任务/白板/设置再切回聊天，都会销毁并重建 `ChatWorkspace`，导致选中的私聊会话、输入框草稿与引用回复全部丢失。
4. **`ChatWorkspace.tsx` 单体过重（824 行）且打字时全量重渲染**：侧边会话栏、消息气泡、逻辑与滚动控制全耦合在一起；每轮渲染会在所有会话里反复 `allMessages.filter(...)`（$O(N \times M)$），且输入框每次敲字都会重跑全部消息气泡的 Markdown / 代码块解析。
5. **网络请求与工具函数重复散落**：各组件各自手写 `fetch` + `res.json()`（遇到非 JSON 错误页会抛晦涩解析错）以及重复的 `formatTime`、`formatSize`、`joinWorkspacePath` 等函数。
6. **脚手架死文件与开发期占位文案残留**：`src/App.css`、`src/assets/*`、`public/icons.svg` 未被引用；`index.html` 标题仍为 `web-next`，`App.tsx` 导航按钮残留 `第 3/4 批接入` 提示。

---

## 二、本次落地的结构优化

| 文件 | 改动与收益 |
| :--- | :--- |
| [src/types/warroom.ts](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/types/warroom.ts) | 修复 `PublicSettings` 冒号语法错误，补全 `ApprovalCard` 后端字段 |
| [src/lib/api.ts](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/lib/api.ts) | 新增统一 `apiGet` / `apiPost`，安全解析 JSON 与统一中文错误提取 |
| [src/lib/format.ts](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/lib/format.ts) | 收敛 `formatTime`、`formatSize`、`getAvatarColor`、`joinWorkspacePath`、`shortDirName`、`formatRemain` |
| [src/hooks/useWarroomStream.ts](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/hooks/useWarroomStream.ts) | 封装 SSE + 重连 + 版本防覆盖 + 智能降级轮询（SSE 连通时降为 21 秒兜底，断线时 3 秒重试），清零 React 19 effect lint 报错 |
| [src/App.tsx](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/App.tsx) & [index.html](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/index.html) | 切 Tab 保活 `ChatWorkspace`（草稿/私聊对象/抽屉状态不丢失），更新标题与语言标签 |
| [src/components/ChatSidebar.tsx](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/components/ChatSidebar.tsx) & [ChatMessageItem.tsx](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/components/ChatMessageItem.tsx) & [MessageContent.tsx](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/components/MessageContent.tsx) | 拆分侧边栏与消息项并全部用 `React.memo` + `useMemo` / `useCallback` + `Map` $O(1)$ 引用查找，实现打字零冗余重渲染 |
| [src/components/ChatWorkspace.tsx](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/components/ChatWorkspace.tsx) | 从 824 行瘦身并统一接入 `apiPost`、定时器卸载清理与 $O(1)$ 分组 |
| [BlackboardPanel.tsx](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/components/BlackboardPanel.tsx) / [AuthCenterPanel.tsx](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/components/AuthCenterPanel.tsx) / [TaskBoardPanel.tsx](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/components/TaskBoardPanel.tsx) / [SettingsPanel.tsx](file:///d:/Antigravity/多Agent共享作战室_261130/web-next/src/components/SettingsPanel.tsx) | 统一接入 `apiGet`/`apiPost`/`format.ts`；修复 `BlackboardPanel` 编辑草稿防覆盖与 lint 报错；`AuthCenterPanel` 补全审批详情与 30 秒倒计时刷新 |
| 模板清理 | 删除未引用的 `src/App.css`、`src/assets/{react.svg,vite.svg,hero.png}`、`public/icons.svg` |

---

## 三、验证结果

- **`npm run lint`（`eslint .`）**：**0 error，0 warning**。
- **`npm run build`（`tsc -b && vite build`）**：**通过**（2,226 modules，`dist/assets/index-*.js` 312.39 kB / gzip 91.53 kB，耗时 622ms）。
- **后端全量测试**：**41/41 PASS**（0 fail，未受影响）。
- **现网双端状态**：`http://localhost:5173/` 与 `http://127.0.0.1:18960/api/state` 均正常运行。
