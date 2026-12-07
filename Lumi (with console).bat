@echo off
title Lumi
cd /d "%~dp0"
python --version >nul 2>&1 || (
  echo Python wasn't found. Install Python 3.11 or newer from python.org ^(tick "Add python.exe to PATH"^), then open this again.
  pause
  exit /b 1
)
python server.py --app
pause
