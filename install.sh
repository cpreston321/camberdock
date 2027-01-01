#!/usr/bin/env bash
# Installs Camberdock on this server, with Coolify if it is missing.
#
#   curl -fsSL <address of this file> | sudo bash
#   curl -fsSL <address of this file> | sudo bash -s -- --domain panel.example.com
#
# --domain HOST    Use this address instead of a free one under sslip.io
# --email ADDRESS  Login for Coolify, when it has to be installed
# --version X      A release instead of the newest
# --yes            Do not ask anything
#
# Afterwards this file is on the server as `camberdock`:
#
#   sudo camberdock update      The newest release. Takes the options above.
#   sudo camberdock check       Change nothing: say what works and what does not
#   sudo camberdock password    Turn off the Cloudflare sign-in the panel set up, and go back to its password
#   sudo camberdock uninstall   Remove it. Asks before deleting backups; --delete-data answers yes to that.
set -euo pipefail

DIR=${CAMBERDOCK_DIR:-/data/camberdock}
REPO=ghcr.io/cpreston321/camberdock
PORT=43900
COMMAND=${CAMBERDOCK_COMMAND:-/usr/local/bin/camberdock}
ROUTES=/data/coolify/proxy/dynamic
TOKEN_NAME='Camberdock installer'
UNITS=/etc/systemd/system
# The last version that was seen working. The name keeps cleanups from deleting it, because it is the way back.
KEPT=camberdock:kept
TOKEN_LINK='https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22access%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access_acct%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=Camberdock%20removal%2C%20delete%20after%20use'
IMAGE=${CAMBERDOCK_IMAGE:-}
DOMAIN='' EMAIL='' VERSION='' MODE=install YES=false DELETE_DATA=false
COOLIFY_LOGIN=''
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)

if [ -t 1 ]; then B=$'\033[1m' D=$'\033[2m' G=$'\033[32m' Y=$'\033[33m' R=$'\033[31m' N=$'\033[0m'; else B='' D='' G='' Y='' R='' N=''; fi
step() { printf '\n%s%s%s\n' "$B" "$1" "$N"; }
ok() { printf '  %s✓%s %s\n' "$G" "$N" "$1"; }
warn() { printf '  %s!%s %s\n' "$Y" "$N" "$1"; }
bad() { printf '  %s✗%s %s\n' "$R" "$N" "$1"; }
die() { bad "$1" >&2; shift; for line in "$@"; do printf '    %s\n' "$line" >&2; done; exit 1; }

# The script itself arrives on standard input, so answers come from the terminal.
ask() {
  local reply=''
  if ! { exec 3<>/dev/tty; } 2>/dev/null; then die 'There is no terminal to ask on.' "$2"; fi
  printf '  %s ' "$1" >&3
  IFS= read -r reply <&3 || true
  exec 3>&-
  printf '%s' "$reply"
}
# For what cannot be taken back, so Enter means no.
sure() {
  local reply
  reply=$(ask "$1 [y/N]" 'Run it again with --yes.') || exit 1
  case "$reply" in y | Y | yes) return 0 ;; *) return 1 ;; esac
}
ask_secret() {
  local reply=''
  { exec 3<>/dev/tty; } 2>/dev/null || return 0
  printf '  %s ' "$1" >&3
  IFS= read -rs reply <&3 || true
  printf '\n' >&3
  exec 3>&-
  printf '%s' "$reply"
}
confirm() {
  $YES && return 0
  local reply
  reply=$(ask "$1 [Y/n]" 'Run it again with --yes.') || exit 1
  case "$reply" in '' | y | Y | yes) ;; *) die 'Stopped. Nothing was changed.' ;; esac
}

running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = true ]; }
setting() { [ -f "$DIR/.env" ] && sed -n "s/^$1=//p" "$DIR/.env" | tail -1 || true; }
save_setting() {
  local file="$DIR/.env" next
  next=$(mktemp "$DIR/.env.XXXXXX")
  grep -v "^$1=" "$file" > "$next" 2>/dev/null || true
  printf '%s=%s\n' "$1" "$2" >> "$next"
  mv "$next" "$file"
}
forget_setting() { sed -i "/^$1=/d" "$DIR/.env"; }
compose() { (cd "$DIR" && docker compose "$@"); }
random() { openssl rand -hex "$1"; }

arguments() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --domain) DOMAIN=${2:?--domain needs an address}; shift ;;
      --email) EMAIL=${2:?--email needs an address}; shift ;;
      --version) VERSION=${2:?--version needs a release}; shift ;;
      --yes | -y) YES=true ;;
      --delete-data) DELETE_DATA=true ;;
      update) MODE=install ;;
      check | --check) MODE=check ;;
      password) MODE=password ;;
      # Run by systemd when the panel leaves a request.
      serve-request) MODE=request ;;
      uninstall | --uninstall) MODE=uninstall ;;
      help | --help | -h) MODE=help ;;
      *) die "Unknown option: $1" 'Commands: update, check, password, uninstall. Options: --domain HOST, --email ADDRESS, --version X, --delete-data, --yes' ;;
    esac
    shift
  done
  DOMAIN=$(printf '%s' "$DOMAIN" | tr '[:upper:]' '[:lower:]' | sed -e 's|^https\{0,1\}://||' -e 's|/.*$||')
  if [ -n "$DOMAIN" ] && ! [[ $DOMAIN =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]]; then die "$DOMAIN is not a host name, like panel.example.com"; fi
  if [ -n "$VERSION" ] && ! [[ $VERSION =~ ^[A-Za-z0-9._-]+$ ]]; then die 'That is not a release.'; fi
}

# The image to install, or nothing when CAMBERDOCK_IMAGE names one that may only exist here.
wanted_image() {
  local current
  [ -z "$IMAGE" ] || return 0
  current=$(setting CAMBERDOCK_FOLLOW)
  if [ -n "$VERSION" ]; then printf '%s' "$REPO:$VERSION"
  # A release someone chose stays chosen until they name another one.
  else printf '%s' "${current:-$REPO:latest}"; fi
}

# Asked over HTTPS, because Docker may not be here yet.
published() {
  local name=${1#ghcr.io/} token
  [ "$name" != "$1" ] || return 0
  token=$(curl -fsS -m 15 "https://ghcr.io/token?scope=repository:${name%:*}:pull" 2>/dev/null | sed -n 's/.*"token":"\([^"]*\)".*/\1/p' || true)
  curl -fsS -m 15 -o /dev/null -I -H "Authorization: Bearer $token" -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' "https://ghcr.io/v2/${name%:*}/manifests/${name##*:}" 2>/dev/null
}

# Everything that would stop the install later, found before anything is changed.
preflight() {
  step 'Checking this server'
  [ "$(uname -s)" = Linux ] || die 'This runs on the Linux server that will hold Camberdock.'
  [ "$(id -u)" = 0 ] || die 'Run this as root.' 'Put sudo before bash.'
  case "$(uname -m)" in x86_64 | aarch64 | arm64) ;; *) die "Camberdock has no build for $(uname -m)." ;; esac
  command -v curl >/dev/null || die 'curl is missing.' 'Install it with your package manager first.'

  local memory disk where=/
  memory=$(awk '/^MemTotal/ {print int($2 / 1024)}' /proc/meminfo)
  [ "$memory" -ge 1700 ] || die "This server has $memory MB of memory. Coolify alone needs 2 GB."
  if [ "$memory" -ge 3500 ]; then ok "$((memory / 1024)) GB of memory"; else warn "$memory MB of memory is enough for the panel and one small Convex. 4 GB is comfortable."; fi
  [ -d /var/lib/docker ] && where=/var/lib/docker
  disk=$(df -Pm "$where" | awk 'NR == 2 {print int($4 / 1024)}')
  [ "$disk" -ge 8 ] || die "Only $disk GB of disk is free. At least 8 GB is needed."
  if [ "$disk" -ge 20 ]; then ok "$disk GB of disk free"; else warn "$disk GB of disk free. Backups will fill that soon."; fi

  if command -v docker >/dev/null && running coolify; then
    ok 'Coolify is running'
    HAS_COOLIFY=true
  elif [ -d /data/coolify/source ]; then
    die 'Coolify is installed but not running.' 'Start it first: docker start coolify coolify-db coolify-redis'
  else
    HAS_COOLIFY=false
    local port busy=''
    for port in 80 443 8000; do
      if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then busy="$busy $port"; fi
    done
    [ -z "$busy" ] || die "Something already uses port$busy." 'Coolify needs 80, 443 and 8000. Stop that program, or use a fresh server.'
    ok 'Ports 80, 443 and 8000 are free'
  fi

  if [ -n "$(wanted_image)" ] && ! published "$(wanted_image)"; then
    die "$(wanted_image) cannot be downloaded." 'Check the release name and that this server reaches ghcr.io.'
  fi

  if $HAS_COOLIFY; then
    local other
    other=$(docker ps --filter label=org.opencontainers.image.title=Camberdock --format '{{.Names}} {{.Label "com.docker.compose.project"}}' | awk '$2 != "camberdock" {print $1; exit}')
    [ -z "$other" ] || die "Camberdock already runs here as $other." 'Two panels would fight over the same instances. Update that one where you deployed it.'
  fi
}

# Shown however the run ends, because Coolify is already there by then.
show_login() {
  [ -n "${IP:-}" ] || IP=$(public_ip)
  if [ -n "$COOLIFY_LOGIN" ]; then
    printf '\n%sYour Coolify login%s (http://%s:8000)\n\n  %s\n  %s\n\n  %sAlso in %s/coolify-login.txt. Save it in your password manager, then delete that file.%s\n' "$B" "$N" "${IP:-this-server}" "$EMAIL" "$COOLIFY_LOGIN" "$D" "$DIR" "$N"
  fi
}

install_coolify() {
  step 'Installing Coolify'
  if [ -z "$EMAIL" ]; then
    $YES && die 'Coolify needs a login.' 'Add --email you@example.com'
    EMAIL=$(ask 'Email for your Coolify login:' 'Add --email you@example.com') || exit 1
  fi
  [[ $EMAIL =~ ^[^[:space:]@\'\"\\]+@[^[:space:]@\'\"\\]+\.[^[:space:]@\'\"\\]+$ ]] || die 'That is not an email address.'
  local password script log
  # Created now, because a Coolify without a user lets the first visitor claim it.
  password="Aa1!$(head -c 18 /dev/urandom | base64 | tr -d '+/=')"
  script=$(mktemp) log=$(mktemp /tmp/camberdock-coolify.XXXXXX)
  curl -fsSL https://cdn.coollabs.io/coolify/install.sh -o "$script" || die 'Could not download the Coolify installer.'
  printf '  %sUsing the official installer. This takes about two minutes.%s\n' "$D" "$N"
  if ! ROOT_USERNAME=admin ROOT_USER_EMAIL="$EMAIL" ROOT_USER_PASSWORD="$password" bash "$script" > "$log" 2>&1 < /dev/null; then
    tail -15 "$log" >&2
    die 'Coolify did not install.' "Its full output is in $log. Fix that, then run this again."
  fi
  rm -f "$script" "$log"
  running coolify || die 'Coolify was installed but is not running.' 'Look at: docker logs coolify'
  umask 077
  mkdir -p "$DIR"
  printf 'Coolify login\nEmail: %s\nPassword: %s\n' "$EMAIL" "$password" > "$DIR/coolify-login.txt"
  COOLIFY_LOGIN=$password
  trap show_login EXIT
  ok 'Coolify is installed'
}

# Coolify has no way to make its first API token from outside, so its own code makes it.
coolify_php() { docker exec -i coolify sh -c 'cat > /tmp/camberdock.php && php artisan tinker --execute="$(cat /tmp/camberdock.php)"; rm -f /tmp/camberdock.php' 2>&1; }

token_works() {
  [ -n "$1" ] || return 1
  printf 'header = "Authorization: Bearer %s"\n' "$1" | docker exec -i coolify curl -fsS -m 10 -o /dev/null -K - http://127.0.0.1:8080/api/v1/servers 2>/dev/null
}

connect_coolify() {
  step 'Connecting to Coolify'
  local token output allowed
  token=$(setting COOLIFY_TOKEN)
  if token_works "$token"; then
    ok 'The API token still works'
  else
    for _ in 1 2 3 4 5 6; do
      output=$(coolify_php <<PHP || true
\$settings = App\\Models\\InstanceSettings::get();
if (! \$settings->is_api_enabled) { \$settings->update(['is_api_enabled' => true]); echo 'CAMBERDOCK_API_WAS_OFF'.PHP_EOL; }
\$team = App\\Models\\Server::findOrFail(0)->team;
\$owner = \$team->members()->wherePivot('role', 'owner')->firstOrFail();
session(['currentTeam' => \$team]);
\$owner->tokens()->where('name', '$TOKEN_NAME')->delete();
echo 'CAMBERDOCK_TOKEN='.\$owner->createToken('$TOKEN_NAME', ['read', 'read:sensitive', 'write', 'deploy'])->plainTextToken.PHP_EOL;
PHP
      )
      case "$output" in *CAMBERDOCK_API_WAS_OFF*) save_setting CAMBERDOCK_API_WAS_OFF true ;; esac
      token=$(printf '%s\n' "$output" | sed -n 's/^.*CAMBERDOCK_TOKEN=\([0-9]*|[A-Za-z0-9]*\).*$/\1/p' | head -1)
      [ -n "$token" ] && break
      sleep 5
    done
    [ -n "$token" ] || die 'Coolify would not make an API token.' "$(printf '%s' "$output" | tail -3)" 'Has someone signed up in Coolify yet? Its first user has to exist.'
    save_setting COOLIFY_TOKEN "$token"
    if token_works "$token"; then
      ok 'Turned on the Coolify API and made a token for the panel'
    else
      allowed=$(docker network inspect coolify -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null || true)
      die 'Coolify refuses its new token.' "If Coolify limits API access by address (Settings, Advanced), allow $allowed" 'Then run this again.'
    fi
  fi
}

public_ip() {
  local ip
  ip=$(curl -4fsS -m 10 https://cloudflare.com/cdn-cgi/trace 2>/dev/null | sed -n 's/^ip=//p' || true)
  [ -n "$ip" ] || ip=$(curl -4fsS -m 10 https://ipv4.icanhazip.com 2>/dev/null || true)
  [[ $ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] && printf '%s' "$ip"
  return 0
}

# The Compose files and this script travel in the image, so they always fit it.
unpack() {
  local file target
  for file in docker-compose.yaml compose.install.yaml install.sh; do
    target=$DIR/$file
    [ "$file" != install.sh ] || target=$COMMAND
    if ! docker run --rm --network none --entrypoint cat "$1" "/app/$file" > "$target.new" 2>/dev/null || [ ! -s "$target.new" ]; then
      rm -f "$target.new"
      return 1
    fi
    [ "$file" != install.sh ] || chmod 755 "$target.new"
    mv "$target.new" "$target"
  done
}

# A container cannot replace itself, so systemd watches for its request. The two folders are made here, by root:
# the panel may only write in `ask`, and root never writes there, so no link planted in it can lead root elsewhere.
install_helper() {
  mkdir -p "$DIR/updates/ask" "$DIR/updates/told"
  chmod 755 "$DIR/updates" "$DIR/updates/told"
  chown 1000:1000 "$DIR/updates/ask"
  if [ ! -d /run/systemd/system ]; then
    rm -f "$DIR/updates/told/helper"
    return 0
  fi
  cat > "$UNITS/camberdock-update.service" <<UNIT
[Unit]
Description=Update Camberdock when its panel asks
After=docker.service

[Service]
Type=oneshot
ExecStart=$COMMAND serve-request
TimeoutStartSec=1200
UNIT
  cat > "$UNITS/camberdock-update.path" <<UNIT
[Unit]
Description=Watch for update requests from the Camberdock panel

[Path]
PathExists=$DIR/updates/ask/request
PathExists=$DIR/previous/switching

[Install]
WantedBy=multi-user.target
UNIT
  chmod 644 "$UNITS/camberdock-update.service" "$UNITS/camberdock-update.path"
  if systemctl daemon-reload && systemctl enable --now camberdock-update.path >/dev/null 2>&1; then
    echo 1 > "$DIR/updates/told/helper"
    chmod 644 "$DIR/updates/told/helper"
  else
    rm -f "$DIR/updates/told/helper"
    warn 'Could not start the update helper. Update with: sudo camberdock update'
  fi
}

place_files() {
  step 'Installing Camberdock'
  umask 077
  mkdir -p "$DIR"
  touch "$DIR/.env"
  [ -n "$IMAGE" ] || IMAGE=$(wanted_image)
  if docker pull -q "$IMAGE" >/dev/null 2>&1; then ok "Downloaded $IMAGE"
  elif docker image inspect "$IMAGE" >/dev/null 2>&1; then warn "Could not download $IMAGE, so the copy already here is used"
  else die "Could not download $IMAGE." 'Check the release name and that this server reaches ghcr.io.'; fi

  unpack "$IMAGE" || die "This image holds no installer files. Use a newer release."
  save_setting CAMBERDOCK_IMAGE "$IMAGE"
  save_setting CAMBERDOCK_FOLLOW "$IMAGE"
  save_setting COMPOSE_PROJECT_NAME camberdock
  save_setting COMPOSE_FILE docker-compose.yaml:compose.install.yaml
  install_helper
  # Only Traefik reads this folder. With Caddy the panel keeps the address it has.
  if [ -d "$ROUTES" ]; then
    # Docker makes a folder of a file it is asked to share and cannot find.
    [ ! -d "$ROUTES/camberdock.yaml" ] || rmdir "$ROUTES/camberdock.yaml"
    [ -s "$ROUTES/camberdock.yaml" ] || printf '# Camberdock writes its own address here.\n' > "$ROUTES/camberdock.yaml"
    chown 1000:1000 "$ROUTES/camberdock.yaml"
    chmod 644 "$ROUTES/camberdock.yaml"
    save_setting CAMBERDOCK_ROUTE_FILE "$ROUTES/camberdock.yaml"
  fi
  [ -n "$(setting BACKUP_HOUR)" ] || save_setting BACKUP_HOUR 3
  [ -n "$(setting SETUP_CODE)" ] || save_setting SETUP_CODE "$(random 12 | tr '[:lower:]' '[:upper:]')"
  [ -n "$(setting CAMBERDOCK_PORT)" ] || save_setting CAMBERDOCK_PORT "$PORT"
}

choose_address() {
  IP=$(setting SERVER_IP)
  [ -n "$IP" ] || IP=$(public_ip)
  [ -z "$IP" ] || save_setting SERVER_IP "$IP"
  HOST=${DOMAIN:-$(setting CAMBERDOCK_HOST)}
  if [ -z "$HOST" ]; then
    [ -n "$IP" ] || die "Could not work out this server's public address." 'Give the panel an address: --domain panel.example.com'
    HOST="camberdock.${IP//./-}.sslip.io"
  fi
  save_setting CAMBERDOCK_HOST "$HOST"
}

# Set once people sign in through the Cloudflare Access the panel made.
own_address() { curl -fsS -m 5 "http://127.0.0.1:$(setting CAMBERDOCK_PORT)/api/auth" 2>/dev/null | sed -n 's/.*"address":"\(https:[^"]*\)".*/\1/p' || true; }
panel_mode() { curl -fsS -m 5 "http://127.0.0.1:$(setting CAMBERDOCK_PORT)/api/auth" 2>/dev/null | sed -n 's/.*"mode":"\([a-z]*\)".*/\1/p' || true; }

version_of() { docker run --rm --network none --entrypoint cat "$1" /app/package.json 2>/dev/null | sed -n 's/^ *"version": *"\([A-Za-z0-9._-]*\)".*/\1/p' | head -1; }
tell() {
  local reason=${3:-}
  printf '{"state":"%s","version":"%s","reason":"%s","at":%s}\n' "$1" "$2" "${reason//[^A-Za-z0-9 .,:\/_-]/}" "$(date +%s)" > "$DIR/updates/told/status.new"
  chmod 644 "$DIR/updates/told/status.new"
  mv "$DIR/updates/told/status.new" "$DIR/updates/told/status.json"
}
# Answering, on the image it should be on, and still so a moment later.
settled() {
  local id
  for _ in $(seq "${CAMBERDOCK_SETTLE_TRIES:-45}"); do
    if [ -n "$(panel_mode)" ]; then
      sleep 8
      id=$(compose ps -q panel 2>/dev/null)
      if [ -n "$(panel_mode)" ] && [ "$(docker inspect -f '{{.Image}} {{.RestartCount}}' "$id" 2>/dev/null)" = "$1 0" ]; then return 0; fi
    fi
    sleep 2
  done
  return 1
}

# Back to the version that worked, with the settings it had.
go_back() {
  local kept=$DIR/previous
  mkdir -p "$DIR/failed"
  compose logs --tail 200 panel > "$DIR/failed/$1.log" 2>&1 || true
  compose stop panel >/dev/null 2>&1 || true
  cp "$kept/docker-compose.yaml" "$kept/compose.install.yaml" "$DIR/"
  install -m 755 "$kept/install.sh" "$COMMAND"
  save_setting CAMBERDOCK_IMAGE "$KEPT"
  if [ -s "$kept/settings.tgz" ]; then docker run --rm -i --network none --user 0:0 -v camberdock_panel-data:/data --entrypoint tar "$KEPT" -xzpf - -C /data < "$kept/settings.tgz" || true; fi
  tell failed "$1" "It did not start, so the version before it was put back. Its log is in $DIR/failed."
  rm -f "$kept/switching"
  compose up -d --no-build --remove-orphans >/dev/null 2>&1
}

serve_request() {
  local file=$DIR/updates/ask/request word='' follow new old version kept=$DIR/previous
  # Left by a switch that a power cut or a kill ended halfway. systemd starts this again when it finds it.
  if [ -f "$kept/switching" ]; then
    go_back "$(cat "$kept/switching")"
    return 0
  fi
  if [ -f "$file" ] && [ ! -L "$file" ]; then word=$(head -c 10 "$file" | tr -cd '[:lower:]'); fi
  rm -rf "$file"
  case "$word" in download | switch) ;; *) return 0 ;; esac
  follow=$(setting CAMBERDOCK_FOLLOW)
  [ -n "$follow" ] || return 0
  umask 077
  # However this ends, the panel hears about it. Otherwise its card would say Updating for a long time.
  trap 'tell unavailable "" "The update stopped before it changed anything. See: journalctl -u camberdock-update"' EXIT
  old=$(docker inspect -f '{{.Image}}' "$(compose ps -aq panel)")
  if ! docker tag "$old" "$KEPT" 2>/dev/null; then
    trap - EXIT
    tell unavailable '' 'The image of the running version is gone, so there would be no way back. Run: sudo camberdock update'
    return 0
  fi
  # What runs is started by that name from here on, so a restart in between never picks up the new release unasked.
  save_setting CAMBERDOCK_IMAGE "$KEPT"
  if ! docker pull -q "$follow" >/dev/null 2>&1 && ! docker image inspect "$follow" >/dev/null 2>&1; then
    trap - EXIT
    tell unavailable '' 'The new version could not be downloaded.'
    return 0
  fi
  new=$(docker image inspect -f '{{.Id}}' "$follow")
  version=$(version_of "$follow")
  if [ "$new" = "$old" ]; then
    trap - EXIT
    tell 'done' "$version"
    return 0
  fi
  if [ "$word" = download ]; then
    trap - EXIT
    tell downloaded "$version"
    return 0
  fi

  trap - EXIT
  tell switching "$version"
  rm -rf "$kept"
  mkdir -p "$kept"
  cp "$DIR/docker-compose.yaml" "$DIR/compose.install.yaml" "$kept/"
  cp "$COMMAND" "$kept/install.sh"
  printf '%s' "$version" > "$kept/switching"
  compose stop panel >/dev/null 2>&1
  # Settings only: a backup made meanwhile is never undone.
  if ! docker run --rm --network none --user 0:0 -v camberdock_panel-data:/data:ro --entrypoint sh "$KEPT" -c 'cd /data && find . -maxdepth 1 -type f -print0 | tar --null -czf - -T -' > "$kept/settings.tgz.new"; then
    rm -f "$kept/switching" "$kept/settings.tgz.new"
    compose start panel >/dev/null 2>&1
    tell unavailable '' 'The settings could not be saved first, so nothing was changed. Is the disk full?'
    return 0
  fi
  mv "$kept/settings.tgz.new" "$kept/settings.tgz"
  if unpack "$follow" && save_setting CAMBERDOCK_IMAGE "$follow" && compose up -d --no-build --remove-orphans >/dev/null 2>&1 && settled "$new"; then
    rm -f "$kept/switching"
    install_helper
    docker tag "$new" "$KEPT"
    tell 'done' "$version"
    docker image prune -f --filter label=org.opencontainers.image.title=Camberdock >/dev/null 2>&1 || true
    return 0
  fi

  go_back "$version"
}

start() {
  compose up -d --no-build --remove-orphans --quiet-pull >/dev/null 2>"$DIR/start.log" || { tail -5 "$DIR/start.log" >&2; die 'The containers did not start.' "See $DIR/start.log"; }
  rm -f "$DIR/start.log"

  for _ in $(seq 45); do
    if [ -n "$(panel_mode)" ]; then
      docker tag "$(docker inspect -f '{{.Image}}' "$(compose ps -q panel)")" "$KEPT" 2>/dev/null || true
      ok 'Camberdock is running'
      return
    fi
    sleep 2
  done
  compose logs --tail 15 panel >&2
  die 'Camberdock did not answer within 90 seconds.' "More: cd $DIR && docker compose logs panel"
}

# Asked through the proxy on this server. A trusted certificate also proves the internet reaches port 80,
# because that is how Let's Encrypt checked.
secure() { curl -fsS -m 5 -o /dev/null --resolve "$1:443:127.0.0.1" "https://$1/health" 2>/dev/null; }
points_here() {
  local found
  found=$(getent ahostsv4 "$1" 2>/dev/null | awk '{print $1; exit}' || true)
  FOUND_IP=$found
  [ -n "$found" ] && { [ "$found" = "$IP" ] || [ -z "$IP" ]; }
}

# What the proxy says went wrong with the certificate since this run began.
certificate_problem() {
  docker logs --since "$STARTED" coolify-proxy 2>&1 | grep -F "$HOST" | grep -F 'Unable to obtain ACME certificate' | tail -1 || true
}

wait_for_certificate() {
  local try problem
  for try in $(seq "${CAMBERDOCK_CERT_TRIES:-30}"); do
    secure "$HOST" && return 0
    problem=$(certificate_problem)
    case "$problem" in *'firewall problem'* | *rateLimited* | *NXDOMAIN*) return 1 ;; esac
    # The proxy asks again only when a route comes back, and the first order of a brand-new account can fail.
    if [ -n "$problem" ] && [ $((try % 10)) = 5 ]; then
      compose stop panel >/dev/null 2>&1
      sleep 4
      compose start panel >/dev/null 2>&1
    fi
    sleep 3
  done
  return 1
}

finish() {
  local code='' secured=false
  [ "$(panel_mode)" = setup ] && code="#setup=$(setting SETUP_CODE)"
  if ! points_here "$HOST"; then
    if [ -n "$FOUND_IP" ]; then warn "$HOST points at $FOUND_IP, not at ${IP:-this server}. That is fine behind a proxy such as Cloudflare."
    else warn "$HOST does not exist in DNS yet. Point it at ${IP:-this server}."; fi
  fi
  printf '  %sWaiting for the certificate of %s%s\n' "$D" "$HOST" "$N"
  if [ -z "$(own_address)" ] && wait_for_certificate; then secured=true; fi
  local own
  own=$(own_address)
  if [ -n "$own" ]; then
    printf '\n%sSign in at:%s\n\n  %s\n' "$B" "$N" "$own"
  elif $secured; then
    ok 'HTTPS works'
    printf '\n%sOpen this to %s:%s\n\n  https://%s/%s\n' "$B" "$([ -n "$code" ] && echo 'finish' || echo 'sign in')" "$N" "$HOST" "$code"
  else
    warn "No certificate for $HOST yet, so do not use that address."
    case "$(certificate_problem)" in
      *rateLimited*) printf '    Too many certificates were asked for this name lately. Use your own domain with --domain, or try again in an hour.\n' ;;
      *NXDOMAIN*) printf '    %s does not exist in DNS. Point it at %s, then run this again.\n' "$HOST" "${IP:-this server}" ;;
      *) printf '    The internet has to reach ports 80 and 443 here. Open them in the firewall of your provider, then run this again.\n' ;;
    esac
    printf '\n%sUntil then, from your own computer:%s\n\n  ssh -L %s:127.0.0.1:%s root@%s\n\n  and open http://127.0.0.1:%s/%s\n' "$B" "$N" "$PORT" "$(setting CAMBERDOCK_PORT)" "${IP:-this-server}" "$PORT" "$code"
  fi
  if [ -z "$COOLIFY_LOGIN" ] && [ -f "$DIR/coolify-login.txt" ]; then
    printf '\n%sYour Coolify login is still in %s/coolify-login.txt. Save it in your password manager, then delete that file.%s\n' "$D" "$DIR" "$N"
  fi
  printf '\n%sLater: sudo camberdock update, check, password or uninstall.%s\n' "$D" "$N"
}

check() {
  preflight
  step 'Checking Camberdock'
  local failed=false host
  if [ ! -f "$DIR/docker-compose.yaml" ]; then
    printf '  Not installed yet. Nothing here stops you from installing it.\n'
    return
  fi
  IP=$(setting SERVER_IP) host=$(setting CAMBERDOCK_HOST)
  if [ -n "$(panel_mode)" ]; then ok 'The panel answers'; else bad "The panel does not answer. See: cd $DIR && docker compose logs panel"; failed=true; fi
  [ "$(panel_mode)" != setup ] || warn 'Setup is not finished. Run the installer again for the link.'
  if [ -n "$(compose ps -q --status running sandbox 2>/dev/null)" ]; then ok 'The rehearsal sandbox runs'; else bad 'The rehearsal sandbox does not run'; failed=true; fi
  if token_works "$(setting COOLIFY_TOKEN)"; then ok 'Coolify accepts the token'; else bad 'Coolify refuses the token. Run the installer again to replace it.'; failed=true; fi
  if [ ! -d /run/systemd/system ]; then warn 'No systemd here, so the panel cannot update itself. Use: sudo camberdock update'
  elif systemctl is-active --quiet camberdock-update.path; then ok 'It can update itself'
  else bad 'The update helper is not running. Run the installer again.'; failed=true; fi
  if points_here "$host"; then ok "$host points at this server"; else warn "$host points at ${FOUND_IP:-nothing}, not at $IP"; fi
  if secure "$host"; then ok 'HTTPS works'; else bad "No trusted certificate for $host. Ports 80 and 443 have to be open to the internet."; failed=true; fi
  ! $failed || exit 1
}

use_password() {
  [ -f "$DIR/docker-compose.yaml" ] || die "Camberdock is not installed in $DIR."
  compose exec -T panel test -f /data/access.json 2>/dev/null || die 'The panel did not set up Cloudflare sign-in, or it is not running.'
  confirm 'Let people sign in with the panel password again?'
  compose exec -T panel rm -f /data/access.json
  compose restart panel >/dev/null 2>&1
  ok "The panel password works again at https://$(setting CAMBERDOCK_HOST)"
  printf '  Forgot it? See PANEL_PASSWORD: cd %s && docker compose exec panel cat /data/setup.env\n' "$DIR"
}

# Runs in the panel's image on its data volume, so it works while the panel is stopped or restarting.
# Fails when it cannot look, which is never the same as finding nothing.
in_data() {
  docker volume inspect camberdock_panel-data >/dev/null 2>&1 || return 1
  docker run --rm -i --pull never -v camberdock_panel-data:/data --entrypoint sh "$(setting CAMBERDOCK_IMAGE)" -c "$1"
}

# The application and the DNS record are in someone's Cloudflare account, so only a token of theirs can remove them.
leave_cloudflare() {
  local saved host token said
  if ! saved=$(in_data 'if [ -e /data/access.json ]; then cat /data/access.json; fi' </dev/null 2>/dev/null); then
    CLOUDFLARE_UNKNOWN=true
    return 0
  fi
  [ -n "$saved" ] || return 0
  host=$(printf '%s' "$saved" | sed -n 's/.*"host":"\([^"]*\)".*/\1/p')
  if [ -z "$host" ]; then
    CLOUDFLARE_UNKNOWN=true
    return 0
  fi
  if ! $YES; then
    printf '\n  Cloudflare still has the sign-in for %s. To remove that too, make a token here:\n\n  %s\n\n' "$host" "$TOKEN_LINK"
    token=$(ask_secret 'Paste it, or press Enter to skip:')
    if [ -n "$token" ]; then
      if said=$(printf '%s' "$token" | in_data 'exec bun server/access/remove.ts' 2>&1); then
        ok "Removed from Cloudflare: $(printf '%s' "$said" | paste -sd, - | sed 's/,/, /g'). You can delete the token."
        return
      fi
      warn "Cloudflare: $said"
    fi
  fi
  LEFT_AT_CLOUDFLARE=$host
}

leave_coolify() {
  running coolify || { warn 'Coolify is not running, so its token called Camberdock installer is still there.'; return; }
  local turn_off=false said
  [ "$(setting CAMBERDOCK_API_WAS_OFF)" = true ] && turn_off=true
  # Another token means something else may use the API by now.
  said=$(coolify_php <<PHP || true
\$tokens = Laravel\\Sanctum\\Sanctum::personalAccessTokenModel();
\$tokens::where('name', '$TOKEN_NAME')->delete();
if ($turn_off && \$tokens::count() === 0) { App\\Models\\InstanceSettings::get()->update(['is_api_enabled' => false]); echo 'CAMBERDOCK_API_OFF'; }
echo 'CAMBERDOCK_DONE';
PHP
  )
  case "$said" in *CAMBERDOCK_DONE*) ;; *) warn 'Could not remove the Coolify token. Delete the one called Camberdock installer under Keys & Tokens.'; return ;; esac
  forget_setting COOLIFY_TOKEN
  forget_setting CAMBERDOCK_API_WAS_OFF
  case "$said" in
    *CAMBERDOCK_API_OFF*) ok 'Removed its Coolify token, and turned the Coolify API off again' ;;
    *) ok 'Removed its Coolify token' ;;
  esac
}

uninstall() {
  [ -f "$DIR/docker-compose.yaml" ] || die "Camberdock is not installed in $DIR."
  LEFT_AT_CLOUDFLARE='' CLOUDFLARE_UNKNOWN=false
  local found backups='' size='' image
  # shellcheck disable=SC2016
  if found=$(in_data 'set -e
    [ -d /data/backups ] || { echo 0; exit; }
    list=$(find /data/backups -name "*.zip")
    echo "$(printf %s "$list" | grep -c .) $(du -sh /data/backups | cut -f1)"' </dev/null 2>/dev/null); then
    read -r backups size <<< "$found" || true
  fi
  [[ $backups =~ ^[0-9]+$ ]] || backups=''
  step 'Removing Camberdock'
  printf '  Your Convex instances and Coolify keep running, with all their data.\n'
  $YES || sure 'Remove the panel?' || die 'Stopped. Nothing was changed.'
  if ! $DELETE_DATA && ! $YES; then
    if [ -z "$backups" ]; then printf '\n  Could not look inside the panel'\''s data. It may hold backups of your instances, besides its settings.\n'
    elif [ "$backups" -gt 0 ]; then printf '\n  The panel holds %s %s of your instances%s, and its settings.\n' "$backups" "$([ "$backups" = 1 ] && echo backup || echo backups)" "${size:+ ($size)}"
    else printf '\n  The panel holds its settings, and no backups.\n'; fi
    if sure 'Delete those too? This cannot be undone.'; then DELETE_DATA=true; fi
  fi
  leave_cloudflare
  leave_coolify
  image=$(setting CAMBERDOCK_FOLLOW)
  image=${image:-$(setting CAMBERDOCK_IMAGE)}
  if $DELETE_DATA; then compose down --volumes --remove-orphans >/dev/null 2>&1; else compose down --remove-orphans >/dev/null 2>&1; fi
  systemctl disable --now camberdock-update.path >/dev/null 2>&1 || true
  rm -f "$ROUTES/camberdock.yaml" "$COMMAND" "$UNITS/camberdock-update.path" "$UNITS/camberdock-update.service"
  systemctl daemon-reload >/dev/null 2>&1 || true
  rm -rf "${DIR:?}/updates" "${DIR:?}/previous" "${DIR:?}/failed"
  ok 'Removed the panel, its address and the camberdock command'
  docker image rm "$KEPT" >/dev/null 2>&1 || true
  if docker image rm "$image" >/dev/null 2>&1; then ok 'Removed its image'; else warn "The image $image is still used by something else, so it stays."; fi
  if $DELETE_DATA; then
    rm -f "$DIR/.env" "$DIR/docker-compose.yaml" "$DIR/compose.install.yaml" "$DIR/start.log"
    ok 'Deleted its settings and backups'
    rmdir "$DIR" 2>/dev/null || true
  else
    printf '\n  Kept: the settings in %s and the backups in the Docker volume camberdock_panel-data.\n  Install it again to carry on, or delete both with:\n\n  docker volume rm camberdock_panel-data camberdock_sandbox-sockets camberdock_builder-sockets camberdock_builder-work && rm -r %s\n' "$DIR" "$DIR"
  fi
  if [ -f "$DIR/coolify-login.txt" ]; then
    printf '\n'
    warn "Your Coolify login is still in $DIR/coolify-login.txt. Save it before you delete that folder."
  fi
  if [ -n "$LEFT_AT_CLOUDFLARE" ]; then
    printf '\n  Left in Cloudflare: the Access applications "Camberdock panel" and "Camberdock panel certificates", and the DNS record %s.\n' "$LEFT_AT_CLOUDFLARE"
  fi
  if $CLOUDFLARE_UNKNOWN; then
    printf '\n  Could not check the panel'\''s data for a Cloudflare sign-in. If you set one up, the Access applications "Camberdock panel" and "Camberdock panel certificates" and its DNS record may still be in Cloudflare.\n'
  fi
  printf '\n  Coolify stays, because your instances run on it. Remove those in Coolify first if you want it gone: https://coolify.io/docs/get-started/uninstallation\n'
}

one_at_a_time() {
  command -v flock >/dev/null || return 0
  exec 9> /run/camberdock.lock
  flock -w 900 9 || die 'Another camberdock command is still running.'
}

main() {
  arguments "$@"
  case "$MODE" in
    check) check; return ;;
    request) one_at_a_time; serve_request; return ;;
    password) [ "$(id -u)" = 0 ] || die 'Run this as root.'; use_password; return ;;
    uninstall) [ "$(id -u)" = 0 ] || die 'Run this as root.'; one_at_a_time; uninstall; return ;;
    help) printf 'sudo camberdock update      Install the newest release\nsudo camberdock check       Say what works, change nothing\nsudo camberdock password    Go back from Cloudflare sign-in to the password\nsudo camberdock uninstall   Remove it, and ask about its backups\n'; return ;;
  esac
  preflight
  one_at_a_time
  if [ -f "$DIR/docker-compose.yaml" ]; then ok 'Camberdock is installed. This updates it.'
  elif $HAS_COOLIFY; then confirm 'Turn on the Coolify API, make a token for the panel and install Camberdock?'
  else confirm 'Install Coolify and Camberdock on this server?'; fi
  $HAS_COOLIFY || install_coolify
  umask 077
  mkdir -p "$DIR"
  place_files
  choose_address
  connect_coolify
  step 'Starting'
  start
  finish
}

main "$@"
