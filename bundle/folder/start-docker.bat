@echo off
rem Same thing, using Docker instead of the programs in this folder.
setlocal
cd /d "%~dp0"
if not exist settings.txt set /p "NEWDOMAIN=Your domain, like chat.example.com: "
if not exist settings.txt >settings.txt echo DOMAIN=%NEWDOMAIN%
for /f "tokens=1,* delims==" %%a in (settings.txt) do if "%%a"=="DOMAIN" set "DOMAIN=%%b"
if not defined DOMAIN (
  echo Put your domain in settings.txt, after DOMAIN=, then start again.
  pause
  exit /b 1
)
set "COMPOSE=docker compose --env-file settings.txt"
echo Add these DNS records where you manage your domain. Run this again to re-check.
%COMPOSE% run --rm --no-deps relay node packages/relay/dist/setup-dns.js
%COMPOSE% up -d --wait && echo Enveloped is running: https://%DOMAIN%
%COMPOSE% logs app | findstr /c:"setup code"
pause
