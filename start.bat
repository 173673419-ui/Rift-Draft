@echo off
chcp 65001 >nul
net session >nul 2>&1
if %errorlevel%==0 goto :elevated
echo Requesting Administrator privileges...
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
exit /b

:elevated
cd /d "%~dp0"
echo Starting akari-draft (Admin)...
node src/server.mjs --open
pause
