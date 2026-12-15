@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem Troubleshooting only: runs the chat server in this window so errors are visible.
set "NODE=%~dp0runtime\node\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" server.js
pause
