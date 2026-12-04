@echo off
setlocal
set "PATH=%~dp0.toolchain\node;%PATH%"
set "CSC_IDENTITY_AUTO_DISCOVERY=false"
cd /d "%~dp0"
call npm run pack:win
if errorlevel 1 exit /b 1
echo [Kyson Agent] EXE packaged at dist\win-unpacked\KysonAgent.exe
