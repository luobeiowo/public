# Tauri 2 桌面客户端构建指南

本项目已在 `src-tauri/` 接入轻量级 **Tauri 2** 桌面壳，复用系统原生 WebView2（Windows）作为独立窗口载体，**无需打包 Chromium 或 Python**，与原有 `npm start` / 浏览器访问模式完全兼容。

## 已实现能力

- **无黑框托管后端**：启动时自动探测 `http://127.0.0.1:18960`；若服务尚未运行，自动以 `CREATE_NO_WINDOW` 无控制台窗口方式拉起 `node server/web-bridge.mjs`，日志写入 `logs/web-bridge.log`。
- **就绪后再显示窗口**：后台轮询端口就绪（最长 10 秒），再自动导航并显示独立主窗口，避免白屏或连接拒绝页。
- **系统托盘常驻**：
  - 点击右上角关闭按钮默认隐藏到系统托盘，避免误断正在运行的 Agent 任务；
  - 左键点击托盘图标恢复主窗口；
  - 右键托盘提供 **打开人机工作室**、**在浏览器中打开**、**退出**（仅回收由本客户端拉起的 `node` 子进程，绝不误杀外部手动启动的服务）。
- **零侵入零额外 npm 依赖**：不向根 `package.json` 添加 `dependencies`，不影响现有 `npm test` 与双系统 CI。

## 本机首次编译前提（Windows）

1. **Node.js `>= 22.5.0`**（本项目既有要求）
2. **Rust 工具链**（`rustc` / `cargo`，安装 [rustup](https://rustup.rs/)，Windows 默认带 MSVC 工具链）
3. **Visual Studio Build Tools**（勾选“使用 C++ 的桌面开发”，包含 MSVC 链接器与 Windows SDK）
4. **WebView2 Runtime**（Windows 11 默认自带；Windows 10 若缺失可从微软官网安装）

## 构建与运行命令

在项目根目录执行：

```powershell
# 1. 开发模式（自动编译 Rust 壳并拉起独立窗口）
npm run tauri:dev

# 2. 正式打包（自动先执行 npm run build:web，再产出轻量 .exe / .msi / NSIS 安装包）
npm run tauri:build
```

产物位于：
- 绿色可执行文件：`src-tauri/target/release/human-ai-studio.exe`
- 安装包目录：`src-tauri/target/release/bundle/`

## 环境变量说明（可选）

- `WARROOM_PORT`：自定义本地服务端口（默认 `18960`）。
- `WARROOM_ROOT`：当 `.exe` 被单独拷贝到其他位置运行、且父目录不包含 `server/web-bridge.mjs` 时，用此变量指向项目根目录。

## 下一步增强（可选）

- 如需多尺寸 `.png` / `.icns` 跨平台图标，可运行 `npx --yes @tauri-apps/cli@2 icon path/to/1024x1024.png` 自动生成并更新 `src-tauri/tauri.conf.json`。
- 后续若要做到“小白电脑连 Node.js 都不用装”，可在 `tauri.conf.json` 的 `bundle.externalBin` 中接入官方 Node.js sidecar 二进制或将后端打包为单文件运行时。
