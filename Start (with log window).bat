@echo off
rem Same as "Start LowerThird.vbs" but keeps the window open so you can read errors.
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules\atem-connection call npm install --omit=dev
where node >nul 2>nul || (echo Node.js is not installed. Get the LTS version from https://nodejs.org & pause & exit /b 1)
node server.js
pause
