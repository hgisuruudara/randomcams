@echo off
rem Runs the till server in the background. Started at login by "Bakery Till.vbs".
cd /d "%~dp0..\.."
if not exist data mkdir data
node server\server.js >> data\server.log 2>&1
