@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo =====================================================
echo  Почта-Энерго - веб-сервис с HTTP API (задача 1 хакатона)
echo =====================================================
where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js не найден. Установите Node.js 18+ или запустите Docker Compose.
  pause
  exit /b 1
)
echo Открыть: http://localhost:8080
echo API:      http://localhost:8080/api/health
echo Хранилище: data\store.json
node server.js
pause
