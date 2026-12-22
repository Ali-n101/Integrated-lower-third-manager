@echo off
rem Runs the app with detailed ATEM transfer logging into debug-log.txt (send this file if an upload fails).
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules\atem-connection call npm install --omit=dev
where node >nul 2>nul || (echo Node.js is not installed. Get the LTS version from https://nodejs.org & pause & exit /b 1)
set LT_DEBUG=1
echo Writing detailed log to debug-log.txt ... close this window to stop the app.
node server.js > debug-log.txt 2>&1
