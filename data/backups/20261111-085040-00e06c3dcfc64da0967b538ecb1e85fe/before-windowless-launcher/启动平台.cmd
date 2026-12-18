@echo off
setlocal
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "PYTHONDONTWRITEBYTECODE=1"
set "TEMP=%~dp0data\tmp"
set "TMP=%~dp0data\tmp"
if not exist "%~dp0data\tmp" mkdir "%~dp0data\tmp"
if exist "%~dp0runtime\python.exe" (
  "%~dp0runtime\python.exe" "%~dp0app.py" --data-dir "%~dp0data" --open
  goto :finished
)
if exist "D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\python.exe" (
  "D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\python.exe" "%~dp0app.py" --data-dir "%~dp0data" --open
  goto :finished
)
where /q py
if not errorlevel 1 (
  py -3 "%~dp0app.py" --data-dir "%~dp0data" --open
  goto :finished
)
where /q python
if not errorlevel 1 (
  python "%~dp0app.py" --data-dir "%~dp0data" --open
  goto :finished
)
echo Python 3 is required. This preview does not install any files on drive C.
echo Please run on the prepared computer or provide a local Python runtime.
:finished
if errorlevel 1 pause
endlocal
