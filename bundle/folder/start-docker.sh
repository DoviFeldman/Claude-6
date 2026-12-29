#!/bin/sh
# Same thing, using Docker instead of the programs in this folder.
set -e
cd "$(dirname "$0")"
if [ ! -f settings.txt ]; then
  printf "Your domain, like chat.example.com: "
  read -r domain
  [ -n "$domain" ] || { echo "A domain is needed."; exit 1; }
  (umask 077; printf 'DOMAIN=%s\n# Only if outgoing port 25 is blocked: smtp://user:password@smtp.example.com:587\nRELAY_SMTP_URL=\n' "$domain" > settings.txt)
fi
domain=$(sed -n 's/^DOMAIN=//p' settings.txt | tr -d ' \r')
compose="docker compose --env-file settings.txt"
echo "Add these DNS records where you manage your domain. Run this again to re-check."
$compose run --rm --no-deps relay node packages/relay/dist/setup-dns.js || true
$compose up -d --wait
echo "Enveloped is running: https://$domain"
$compose logs app | grep "setup code" || true
