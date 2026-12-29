@echo off
cd /d "%~dp0"
files\node.exe files\launch.mjs %*
if errorlevel 1 if not defined CI pause
