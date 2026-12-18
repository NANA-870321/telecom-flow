@echo off
setlocal
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "PYTHONDONTWRITEBYTECODE=1"
if exist "%~dp0runtime\pythonw.exe" (
  start "" "%~dp0runtime\pythonw.exe" "%~dp0desktop_launcher.pyw"
  exit /b 0
)
if exist "D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\pythonw.exe" (
  start "" "D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\pythonw.exe" "%~dp0desktop_launcher.pyw"
  exit /b 0
)
where /q pyw
if not errorlevel 1 (
  start "" pyw -3 "%~dp0desktop_launcher.pyw"
  exit /b 0
)
where /q pythonw
if not errorlevel 1 (
  start "" pythonw "%~dp0desktop_launcher.pyw"
  exit /b 0
)
echo A windowless Python 3 runtime is required. No database has been created or changed.
pause
exit /b 1
