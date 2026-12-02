@echo off
chcp 65001 >nul
title Автозапуск агента YouTube
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0client-kit\setup-autostart.ps1"
echo.
pause
