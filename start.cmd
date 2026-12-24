@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
cd /d "%~dp0"

echo ============================================
echo   人机工作室 (Human-AI Studio) 启动器
echo ============================================
echo.

set "NODE_BIN="
if exist "%~dp0runtime\node.exe" (
    set "NODE_BIN=%~dp0runtime\node.exe"
) else (
    for /f "delims=" %%P in ('where node 2^>nul') do (
        if not defined NODE_BIN set "NODE_BIN=%%P"
    )
)

if not defined NODE_BIN (
    echo [错误] 未检测到内置运行时或系统 Node.js，请下载完整便携包或安装 Node.js ^>= 22.5.0：
    echo        https://nodejs.org/
    echo.
    pause
    exit /b 1
)

for /f "tokens=1 delims=." %%V in ('"%NODE_BIN%" -p "process.versions.node"') do set "NODE_MAJOR=%%V"
if %NODE_MAJOR% LSS 22 (
    echo [错误] 当前 Node.js 主版本为 v%NODE_MAJOR%，本项目需要 Node.js ^>= 22.5.0。
    echo        请升级后重试：https://nodejs.org/
    echo.
    pause
    exit /b 1
)

if not exist "data\secrets.local.json" (
    echo [1/3] 首次运行，正在初始化本地示例配置...
    "%NODE_BIN%" scripts\init-config.mjs
    if errorlevel 1 (
        echo [错误] 初始化配置失败，请检查上方输出。
        pause
        exit /b 1
    )
)

if not exist "web\dist\index.html" (
    echo [2/3] 首次运行，正在准备前端界面（仅首次耗时约半分钟）...
    where npm >nul 2>&1
    if errorlevel 1 (
        echo [错误] 缺少 web\dist 前端构建产物且本机未安装 npm，请下载已构建的便携包或安装 Node.js。
        pause
        exit /b 1
    )
    if not exist "web\node_modules" (
        call npm --prefix web ci
        if errorlevel 1 (
            echo [错误] 安装前端依赖失败，请检查网络后重试。
            pause
            exit /b 1
        )
    )
    call npm run build:web
    if errorlevel 1 (
        echo [错误] 构建前端失败，请检查上方输出。
        pause
        exit /b 1
    )
)

echo [3/3] 正在启动人机工作室独立窗口...
"%NODE_BIN%" scripts\launch-dashboard.mjs
if errorlevel 1 (
    echo [错误] 启动失败，请查看 logs\web-bridge.log。
    pause
    exit /b 1
)

exit /b 0
