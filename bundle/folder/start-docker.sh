#!/bin/sh
# Same thing, using Docker instead of the programs in this folder.
set -e
cd "$(dirname "$0")"
if [ ! -f settings.txt ]; then
  echo "Joining a friend who already hosts it? Just press Enter."
  echo "Hosting it for others? Type the domain that points to this computer."
  printf "Domain (or Enter to skip): "
  read -r domain || true
  echo "DOMAIN=$domain" > settings.txt
fi
domain=$(sed -n 's/^DOMAIN=//p' settings.txt | tr -d ' \r')
compose="docker compose --env-file settings.txt -f docker-compose.yml"
if [ -z "$domain" ]; then
  $compose up -d --wait
  echo "Enveloped is running: http://localhost:8787"
else
  compose="$compose -f docker-compose.host.yml"
  $compose run --rm --no-deps relay node packages/relay/dist/setup-dns.js || true
  $compose up -d --wait
  echo "Enveloped is running: https://$domain"
  $compose logs app | grep "setup code" || true
  echo "Friends use this relay address: https://$domain"
fi
