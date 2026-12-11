@echo off
REM Deltastream - double-click this file to start the app on Windows.
REM It installs the needed packages the first time, then starts the app.
title Deltastream
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed, or Windows cannot find it.
  echo Install the LTS version from https://nodejs.org , then double-click start.bat again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo First run: installing packages. This can take a minute...
  REM "npm ci" installs the exact versions listed in package-lock.json.
  call npm ci
  if errorlevel 1 (
    echo.
    echo npm ci failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

REM Ask the app to open the dashboard in your browser once it's ready (on the configured port).
set DELTASTREAM_OPEN=1

call npm start

echo.
echo Deltastream has stopped. You can close this window.
pause
