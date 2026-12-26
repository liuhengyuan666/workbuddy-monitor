@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 20 或更高版本。
  pause
  exit /b 1
)

echo ============================================================
echo   WorkBuddy Monitor · 本地只读实时观测看板 (127.0.0.1)
echo   按 Ctrl+C 或关闭本窗口即可停止服务
echo ============================================================
echo.
node "%~dp0server.mjs" --open
pause
