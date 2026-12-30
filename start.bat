@echo off
title Cutline video editor
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org & pause & exit /b 1)
where ffmpeg >nul 2>nul || (echo FFmpeg is not installed or not on PATH. & pause & exit /b 1)
node server.js --open
pause
