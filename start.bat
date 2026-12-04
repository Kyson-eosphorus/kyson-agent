@echo off
setlocal
set "PATH=%~dp0.toolchain\node;%PATH%"
cd /d "%~dp0"
if not exist "node_modules" (
  echo [Kyson Agent] Installing dependencies first...
  call npm install
  if errorlevel 1 exit /b 1
)
call npm run dev
