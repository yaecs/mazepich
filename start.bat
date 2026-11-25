@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo =====================================================
echo  Почта-Энерго - MVP веб-сервиса (задача 1 хакатона)
echo =====================================================
where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js не найден. Установите Node.js 18+ или запустите: py -3 -m http.server 8080
  pause
  exit /b 1
)
echo Start: http://localhost:8080
node server.js
pause
