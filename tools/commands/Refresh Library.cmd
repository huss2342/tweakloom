@echo off
setlocal
cd /d "%~dp0..\.." || exit /b 1
set "PYTHONPATH=%CD%\src"
set "TL_PYTHON=%CD%\app\maintenance\python\python.exe"
if not exist "%TL_PYTHON%" set "TL_PYTHON=python"
"%TL_PYTHON%" "%CD%\tools\refresh_library.py" %*
set "TL_RESULT=%errorlevel%"
if not "%TL_RESULT%"=="0" (
  echo Refresh failed. See message above and apps\workbench\README.md.
) else (
  echo Library updated. In Tweakloom, press Ctrl+R to reload.
)
if "%~1"=="" pause
exit /b %TL_RESULT%
