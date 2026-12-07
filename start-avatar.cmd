@echo off
setlocal
cd /d "%~dp0"
if exist ".venv\Scripts\python.exe" (
    ".venv\Scripts\python.exe" -X utf8 -m app %*
) else (
    python -X utf8 -m app %*
)
exit /b %errorlevel%
