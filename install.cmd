@echo off
chcp 65001 >nul
title Install YouTube Agent
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0client-kit\install-youtube.ps1"
echo.
pause
