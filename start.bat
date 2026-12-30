@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where npm.cmd >nul 2>nul
if errorlevel 1 (
  echo [Camera2StudioRecording] 未检测到 Node.js / npm，请先安装 Node.js 22.12.0 或更高版本：
  echo   https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo [Camera2StudioRecording] 首次运行，正在自动安装依赖（含 Electron 与内置 FFmpeg）...
  call npm.cmd install
  if errorlevel 1 (
    echo [Camera2StudioRecording] 依赖安装失败，请检查网络连接及 Node.js 版本（需要 ^>= 22.12.0）。
    pause
    exit /b 1
  )
)

echo [Camera2StudioRecording] 正在启动桌面工作站...
call npm.cmd start
if errorlevel 1 (
  echo [Camera2StudioRecording] 启动失败，退出码：%errorlevel%
  pause
  exit /b %errorlevel%
)
endlocal
