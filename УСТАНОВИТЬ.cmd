@echo off
chcp 65001 >nul
title Установка агента YouTube
cd /d "%~dp0"
echo.
echo   Установка агента YouTube. Это займёт несколько минут.
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0client-kit\install-youtube.ps1"
echo.
pause
