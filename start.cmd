@echo off
chcp 65001 >nul
title YouTube Agent
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0client-kit\start-agent.ps1"
echo.
pause
