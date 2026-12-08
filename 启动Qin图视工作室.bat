@echo off
title Qin Vision Studio
cd /d "%~dp0"
rem ASCII only on purpose: cmd mis-parses UTF-8 batch files under chcp 65001.
rem Port defaults to 3888. To change it, set PORT before starting, e.g.: set PORT=3889
where node >nul 2>&1
if errorlevel 1 (
    echo Node.js was not found. Please install Node.js 20.3.0 or newer.
    pause
    exit /b 1
)
node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 20 || (major === 20 && minor >= 3) ? 0 : 1)"
if errorlevel 1 (
    node --version
    echo Node.js 20.3.0 or newer is required.
    pause
    exit /b 1
)
if not exist "node_modules\ssh2\package.json" (
    echo Installing Tela SSH password login component...
    if exist "package-lock.json" (
        call npm.cmd ci --omit=dev --no-audit --no-fund
    ) else (
        call npm.cmd install --omit=dev --no-save --no-audit --no-fund
    )
    if errorlevel 1 echo SSH component not installed. Local and SSH-key modes still work.
)
if "%PORT%"=="" set PORT=3888
echo Starting Qin Vision Studio at http://127.0.0.1:%PORT% ...
start "" http://127.0.0.1:%PORT%
node server.mjs
pause
