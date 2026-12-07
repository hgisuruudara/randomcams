@echo off
title Bakery Till
cd /d "%~dp0"
netstat -ano | findstr ":8080" | findstr LISTENING >nul
if not errorlevel 1 (
  rem Already running, for example started with Windows. Just open it.
  start "" http://localhost:8080
  exit /b 0
)
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and double-click this file again.
  start "" https://nodejs.org
  pause
  exit /b 1
)
node server\server.js --open
pause
