@echo off
rem Same thing, using Docker instead of the programs in this folder.
setlocal
cd /d "%~dp0"
if not exist settings.txt (
  echo Joining a friend who already hosts it? Just press Enter.
  echo Hosting it for others? Type the domain that points to this computer.
  set /p "NEWDOMAIN=Domain (or Enter to skip): "
)
if not exist settings.txt >settings.txt echo DOMAIN=%NEWDOMAIN%
set "DOMAIN="
for /f "tokens=1,* delims==" %%a in (settings.txt) do if "%%a"=="DOMAIN" set "DOMAIN=%%b"
set "COMPOSE=docker compose --env-file settings.txt -f docker-compose.yml"
if not defined DOMAIN (
  %COMPOSE% up -d --wait && echo Enveloped is running: http://localhost:8787
) else (
  %COMPOSE% -f docker-compose.host.yml run --rm --no-deps relay node packages/relay/dist/setup-dns.js
  %COMPOSE% -f docker-compose.host.yml up -d --wait && echo Enveloped is running: https://%DOMAIN%
  %COMPOSE% -f docker-compose.host.yml logs app | findstr /c:"setup code"
  echo Friends use this relay address: https://%DOMAIN%
)
pause
