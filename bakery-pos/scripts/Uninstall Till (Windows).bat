@echo off
title Uninstall Bakery Till
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Bakery Till.vbs" 2>nul
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8080" ^| findstr LISTENING') do taskkill /pid %%p /f >nul 2>nul
echo The till no longer starts with Windows and the server is stopped.
echo Your sales are still in the data folder.
echo To remove the app icon: open the till app, click the ... menu at the top and choose Uninstall,
echo or right-click "Bakery Till" in the Start menu and choose Uninstall.
pause
