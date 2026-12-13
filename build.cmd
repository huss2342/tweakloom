@echo off
rem Quick rebuild of Tweakloom from the current source.
rem   1. Regenerates the library pages (offline; no downloads).
rem   2. Rebuilds the desktop app (tools\start_tweakloom.ps1 build --rebuild).
rem Close Tweakloom and stop any trainer first.
rem Usage: build.cmd                 refresh + rebuild
rem        build.cmd --no-refresh    rebuild only
rem        build.cmd --full-refresh  rebuild the library catalog and map pages
rem                                  even when their inputs are unchanged
rem The refresh reuses the catalog and map pages when nothing they were built
rem from changed since the last full refresh, and says which path it took.
setlocal
cd /d "%~dp0" || exit /b 1

set "TL_PYTHON=%~dp0app\maintenance\python\python.exe"
if not exist "%TL_PYTHON%" set "TL_PYTHON=python"
set "PYTHONPATH=%~dp0src"
set "TL_RESULT=1"
set "TL_REFRESH_ARGS="

if /i "%~1"=="--no-refresh" goto build
if /i "%~1"=="--full-refresh" set "TL_REFRESH_ARGS=--full"
if not exist "%~dp0data\library\" (echo [%time%] No local library in data\library yet; skipping the refresh.& goto build)
echo [%time%] [1/2] Refreshing library pages...
"%TL_PYTHON%" "%~dp0tools\refresh_library.py" %TL_REFRESH_ARGS%
if errorlevel 1 goto failed

:build
echo [%time%] [2/2] Rebuilding Tweakloom from source...
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0tools\start_tweakloom.ps1" build --rebuild
if errorlevel 1 goto failed

set "TL_RESULT=0"
echo [%time%] Done. Start Tweakloom.exe.
goto end

:failed
echo [%time%] Build failed. See the messages above.

:end
if "%~1"=="" pause
exit /b %TL_RESULT%
