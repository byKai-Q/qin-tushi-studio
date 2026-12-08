@echo off
title Qin Vision Studio
cd /d "%~dp0"
rem ASCII only on purpose: cmd mis-parses UTF-8 batch files under chcp 65001.
rem Port defaults to 3888. To change it, set PORT before starting, e.g.: set PORT=3889
if not exist "node_modules\ssh2\package.json" (
    echo Installing Tela SSH password login component...
    call npm.cmd install --no-audit --no-fund
    if errorlevel 1 echo SSH component not installed. Local and SSH-key modes still work.
)
if "%PORT%"=="" set PORT=3888
echo Starting Qin Vision Studio at http://127.0.0.1:%PORT% ...
start "" http://127.0.0.1:%PORT%
node server.mjs
pause
