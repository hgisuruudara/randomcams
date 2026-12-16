@echo off
title Restart Bakery Till
cd /d "%~dp0"
rem Stops the till server and starts it again, so it runs the files now in this folder.
rem Use it after copying in or pulling an update. Sales are saved the moment they are
rem taken, so nothing is lost. A phone that takes a sale meanwhile sends it afterwards.
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and double-click this file again.
  start "" https://nodejs.org
  pause
  exit /b 1
)
echo Stopping the till...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8080" ^| findstr LISTENING') do taskkill /pid %%p /f >nul 2>nul
timeout /t 2 /nobreak >nul
echo Starting the till...
if not exist data mkdir data
set "VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Bakery Till.vbs"
if exist "%VBS%" (
  wscript "%VBS%"
) else (
  start "Bakery Till" /min cmd /c "scripts\windows\till-server.cmd"
)
set /a tries=0
:wait
timeout /t 1 /nobreak >nul
netstat -ano | findstr ":8080" | findstr LISTENING >nul
if not errorlevel 1 goto running
set /a tries+=1
if %tries% lss 30 goto wait
echo The till did not start. Open data\server.log in the till folder to see why.
pause
exit /b 1
:running
echo The till is running again with the files in this folder.
start "" http://localhost:8080
timeout /t 3 /nobreak >nul
