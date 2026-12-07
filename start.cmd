@echo off
setlocal

rem Starts the OpenCode config editor.
rem A port can be passed in: start.cmd 7802
rem The browser opens by itself once the server is listening.
rem Config path and other flags: set OPENCODE_CONFIG or run `bin\node.exe server.mjs --help`.

rem Portable: the bundled runtime wins, PATH is only a fallback.
set "NODE=%~dp0bin\node.exe"
if not exist "%NODE%" set "NODE=node"
cd /d "%~dp0"

set "PORT=%~1"
if "%PORT%"=="" set "PORT=7801"

echo %PORT%| findstr /r "^[0-9][0-9]*$" >nul
if errorlevel 1 (
  echo Invalid port "%PORT%". Usage: start.cmd [port]
  pause
  exit /b 1
)

if /i "%NODE%"=="node" (
  where node >nul 2>nul
  if errorlevel 1 (
    echo Node.js was not found: bin\node.exe is missing and there is no node in PATH.
    pause
    exit /b 1
  )
)

echo.
echo   Starting the config editor...
echo   http://127.0.0.1:%PORT%
echo.
echo   Keep this window open while you work with the editor.
echo.

"%NODE%" "%~dp0server.mjs" --port=%PORT%

echo.
echo   Server stopped.
pause
