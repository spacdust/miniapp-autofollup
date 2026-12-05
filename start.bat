@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
if %ERRORLEVEL% NEQ 0 (
  echo.
  echo Aplikasi berhenti dengan error code %ERRORLEVEL%.
  pause
)
