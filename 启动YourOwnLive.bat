@echo off
cd /d "%~dp0"
if not exist "dist-electron\main\bootstrap.js" goto build
if not exist "dist\index.html" goto build
goto launch

:build
call pnpm build
if errorlevel 1 exit /b %errorlevel%

:launch
start "" "node_modules\electron\dist\electron.exe" .
