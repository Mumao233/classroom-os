@echo off
setlocal DisableDelayedExpansion
set "runtime=__CLASSROOM_RUNTIME__\pwsh.exe"
if not exist "%runtime%" set "runtime=%ProgramFiles%\PowerShell\7\pwsh.exe"
if not exist "%runtime%" (
  echo PowerShell 7.4 or later is required.
  pause
  exit /b 1
)
"%runtime%" -NoLogo -NoProfile -NonInteractive -STA -WindowStyle Hidden -File "%~dp0Delivery.ps1"
exit /b %errorlevel%
