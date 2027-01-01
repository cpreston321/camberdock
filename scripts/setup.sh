#!/bin/sh
set -eu
umask 077
if [ -e .env ]; then echo 'An .env already exists. Edit it directly.' >&2; exit 1; fi
printf 'Coolify HTTPS base URL (without /api/v1): '
read -r url
case "$url" in https://?*) ;; *) echo 'Use an HTTPS address.' >&2; exit 1;; esac
case "$url" in *[!a-zA-Z0-9.:/-]*|*/api/v1*) echo 'Enter a base URL without credentials or API path.' >&2; exit 1;; esac
printf 'Storage for new instances [local/r2/s3] (local): '
read -r storage
case "${storage:=local}" in local|r2|s3) ;; *) exit 1;; esac
printf 'Coolify token (hidden): '
trap 'stty echo' EXIT
stty -echo
IFS= read -r token
stty echo
trap - EXIT
printf '\n'
case "$token" in ''|*[!a-zA-Z0-9._\|=-]*) echo 'Set the token manually using .env.example.' >&2; exit 1;; esac
password=$(openssl rand -hex 32)
set -C
{
  printf 'COOLIFY_API_URL=%s\nCOOLIFY_TOKEN=%s\nPANEL_PASSWORD=%s\nINSTANCE_STORAGE=%s\n' "$url" "$token" "$password" "$storage"
  grep -Ev '^(COOLIFY_API_URL|COOLIFY_TOKEN|PANEL_PASSWORD|INSTANCE_STORAGE)=' .env.example
} > .env
echo 'Saved .env with a generated panel password. Store PANEL_PASSWORD in your password manager.'
echo 'Start with docker compose -f compose.standalone.yml up -d --build'
