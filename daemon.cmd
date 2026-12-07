@echo off
rem daemon's command line. Uses the Node the installer fetched, else the one on PATH.
setlocal
set "DAEMON_NODE=%~dp0..\.tools\node\node.exe"
if not exist "%DAEMON_NODE%" set "DAEMON_NODE=node"
"%DAEMON_NODE%" "%~dp0installer\src\main.ts" %*
