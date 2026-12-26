# Tauri 2 桌面客户端构建与三端发布指南

本项目已在 `src-tauri/` 接入轻量级 **Tauri 2** 桌面壳，复用各平台原生系统 WebView（Windows WebView2 / macOS WKWebView / Linux WebKitGTK）作为独立窗口载体，**无需打包 Chromium 或 Python**，与原有 `npm start` / `bash start.sh` 浏览器模式完全兼容。

## 已实现能力

- **托管后端**　客户端使用本地回环地址和动态端口（`--port 0`）启动独立 Node 子进程，日志位于 `logs/web-bridge.log`。浏览器模式仍可单独启动。
- **启动握手**　客户端等待后端报告实际端口，校验服务身份并申请桌面会话，握手超时为 15 秒。请从托盘打开当前实例，避免猜测端口。
- **系统托盘常驻**：
  - 点击关闭按钮默认隐藏到系统托盘，避免误断正在运行的 Agent 任务；
  - 左键点击托盘图标恢复主窗口；
  - 右键托盘提供 **打开人机工作室**、**在浏览器中打开**、**退出**（仅回收由本客户端拉起的 `node` 子进程，绝不误杀外部手动启动的服务）。
- **三端图标自动生成**：以 `web/public/app-icon-512.png` 为单一源图，构建前通过 `npm run tauri:icons` 自动生成多帧 `.ico`、`.icns` 与多尺寸 `.png`（产物目录 `src-tauri/icons/` 已加入 `.gitignore`）。

## 云端自动构建与发版（推荐，无需本机装 Rust）

- **日常构建**：推送到 `main`（或手动触发）`.github/workflows/desktop.yml`，将在 `windows-latest`、`ubuntu-latest`、`macos-latest` 并行打包并上传 Artifact（保留 14 天）：
  - Windows：`human-ai-studio.exe`、`.msi`、NSIS `-setup.exe`
  - Linux：`human-ai-studio`、`.deb`
  - macOS：`.dmg`
- **正式发版**：推送 `v*.*.*` 标签触发 `.github/workflows/release.yml`，发布源码归档及包含 Node 运行时、服务端和前端的三端便携包。请完整解压后运行。

## 各平台首次运行提示

- **运行条件**　优先使用完整便携包。若单独使用日常构建的客户端，需要准备项目目录和 Node.js（至少 22.5.0），可用 `WARROOM_ROOT` 指定含服务端的项目根目录。
- **macOS 未签名提示**：开源版本未使用付费 Apple Developer 证书签名；首次打开 `.dmg` 中的应用如提示“无法验证开发者”，请在 Finder 中右键点击应用选择「打开」，或在终端执行：
  ```bash
  xattr -cr "/Applications/Human-AI Studio.app"
  ```
- **Linux 托盘图标**：如在 GNOME 桌面环境未显示系统托盘，可安装 AppIndicator 扩展（也可以单独启动浏览器模式）。

## 本机编译前提（可选）

- **Windows**：Node.js `>= 22.5.0`、Rust 工具链（`rustup`）、Visual Studio Build Tools（C++ 桌面开发）、WebView2 Runtime（Win11 自带）。
- **macOS**：Node.js `>= 22.5.0`、Rust 工具链、Xcode Command Line Tools（`xcode-select --install`）。
- **Linux (Ubuntu/Debian)**：Node.js `>= 22.5.0`、Rust 工具链，以及：
  ```bash
  sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf
  ```

在项目根目录执行：

```bash
npm run tauri:dev    # 本地开发调试
npm run tauri:build  # 自动生成三端图标、构建前端并打包
```

## 可选环境变量

- `WARROOM_DATA_DIR` 指定桌面数据目录，默认使用项目下的 `data/`。桌面托管的后端自动选端口，独立网页模式可使用 `WARROOM_PORT`。
- `WARROOM_ROOT`：当桌面客户端不在项目根目录运行时，指向包含 `server/web-bridge.mjs` 的目录。
- `WARROOM_NODE_BIN`：在没有内置运行时的情况下指定 `node` 路径，优先于系统路径。
- `WARROOM_DEMO_MODE=1`：强制以纯内存隔离的离线演示模式启动（固定锁定 L0，不读取或创建真实 `warroom.db`、`roster.json`、`secrets.local.json` 与 `memory/`）；如需返回正式环境，请取消该环境变量并重启应用。
