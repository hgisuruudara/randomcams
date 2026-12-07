@echo off
title Install Bakery Till
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org, then run this file again.
  start "" https://nodejs.org
  pause
  exit /b 1
)
if not exist data mkdir data

echo Step 1 of 3: start the till server with Windows
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "LAUNCHER=%~dp0scripts\windows\till-server.cmd"
echo Set sh = CreateObject("WScript.Shell")> "%STARTUP%\Bakery Till.vbs"
echo sh.Run """%LAUNCHER%""", 0, False>> "%STARTUP%\Bakery Till.vbs"
echo    Done. The server now starts by itself, hidden, each time you sign in.

echo Step 2 of 3: let phones on the Wi-Fi reach the till
echo    Windows asks for permission. Click Yes.
powershell -NoProfile -Command "Start-Process -FilePath '%~dp0scripts\windows\allow-firewall.cmd' -Verb RunAs -Wait" >nul 2>nul
if errorlevel 1 echo    Skipped. If the phone cannot connect, run this file again and click Yes.

echo Step 3 of 3: start the till now
netstat -ano | findstr ":8080" | findstr LISTENING >nul
if errorlevel 1 wscript "%STARTUP%\Bakery Till.vbs"
timeout /t 3 /nobreak >nul
start "" http://localhost:8080
echo.
echo The till is open in your browser. Click "Install app" at the top
echo (Edge or Chrome). The till then has its own icon on the desktop and
echo in the Start menu, and opens in its own window.
echo.
echo To remove the automatic start later, run scripts\Uninstall Till (Windows).bat
echo.
pause
