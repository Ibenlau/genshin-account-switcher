@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem Double-click entry for the account switcher window (panel.ps1).
rem Kept ASCII-only on purpose: cmd reads this file in the system code page.
rem Every path below is quoted, and no ( ) blocks are used, so any folder name works.

set "ROOT=%~dp0"
set "NODE=%ROOT%node\node.exe"
set "PANEL=%ROOT%app\panel.ps1"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"

if not exist "%PANEL%" goto nopanel
if not exist "%NODE%" goto nonode

:run
start "" "%PS%" -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "%PANEL%" -Node "%NODE%"
exit /b 0

:nopanel
echo [Account switcher] Missing file: app\panel.ps1
goto broken

:nonode
echo [Account switcher] Missing file: node\node.exe

:broken
echo Please install again: node tools\install.mjs in the source folder.
echo.
pause
exit /b 1
