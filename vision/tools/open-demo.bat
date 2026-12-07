@echo off
title Open vision demo
cd /d "%~dp0..\.."
set "PY=%~dp0..\..\.venv\python.exe"
if not exist "%PY%" set "PY=python"
echo Using python: %PY%
start "vision-serve" /min "%PY%" vision\tools\serve.py --port 8433
timeout /t 2 >nul
start "" "http://127.0.0.1:8433/vision/runtime/demo.html"
echo.
echo If the page 404s, the server may already be running; check the minimized window.
timeout /t 3 >nul
exit
