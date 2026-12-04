@echo off
setlocal
set "PATH=%~dp0.toolchain\node;%PATH%"
cd /d "%~dp0"
call npm test
