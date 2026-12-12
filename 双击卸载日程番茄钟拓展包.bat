@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ============================================================
echo   猫娘日程与番茄钟拓展包 (neko-planner-addon) 一键卸载
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18+ 后重试。
  pause
  exit /b 1
)

node setup.cjs --uninstall --kill --relaunch
if errorlevel 1 (
  echo.
  echo [提示] 卸载未完成，请查看上方日志信息。
  pause
  exit /b 1
)

echo.
echo [完成] 卸载成功！原桌宠插件与您的历史日程数据已完好保留。
pause
endlocal
