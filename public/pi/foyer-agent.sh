#!/usr/bin/env bash
#
# Foyer agent v2 — runs every minute from a systemd timer (see install.sh).
#
# Two modes:
#   enrolled  /etc/foyer/agent.token exists. Talks to /api/agent/* with a
#             bearer token: vitals in, one command out, every step of the
#             command acknowledged, software updates verified against a
#             signed release manifest.
#   legacy    no token yet. Talks to the old /api/display/<id>/agent route
#             (display-id trust) and waits for an enrollment code, which the
#             admin hands over from the Displays page. Updates are refused
#             in legacy mode: nothing unsigned is ever installed by v2.
#
# Files:
#   /etc/foyer/foyer.env      FOYER_URL, FOYER_DISPLAY_ID, FOYER_DEVICE_ID, FOYER_USER, FOYER_CHROMIUM
#   /etc/foyer/local.env      device settings that survive updates (FOYER_ROTATE, …)
#   /var/lib/foyer/media      the media store (hash-named, verified; state.json)
#   foyer-agent.sh --sync-media   fetch the current playlist's media (run via systemd-run)
#   foyer-media-server.py     ships in the signed release; a change to it needs an AGENT_VERSION bump
#   foyer-cec.sh              optional HDMI-CEC timer (local.env FOYER_CEC_*), also in the release
#   /etc/foyer/agent.token    agent credential (0600, root)
#   /etc/foyer/player.key     player credential (0600, root; read by the kiosk launcher)
#   /etc/foyer/release.pub    Ed25519 public key that signs releases
#   /var/lib/foyer/journal    command journal: "<epoch> <id> <type> <state>" per line
#
# Needs: curl, jq. Optional: grim (Wayland screenshots), scrot (X11),
# wlr-randr (rotation/resolution), iw (Wi-Fi), tailscale, openssl 3 (updates).

set -u
AGENT_VERSION="2.5.0"

# Overridable for the test harness (lib/pi/__tests__/agent-sync.test.ts).
ETC="${FOYER_ETC:-/etc/foyer}"
VAR="${FOYER_VAR:-/var/lib/foyer}"
JOURNAL="$VAR/journal"
mkdir -p "$VAR"

# shellcheck disable=SC1091
[[ -f "$ETC/foyer.env" ]] && source "$ETC/foyer.env"
# shellcheck disable=SC1091
[[ -f "$ETC/local.env" ]] && source "$ETC/local.env"

# Helpers used throughout. Bash defines a function only when it reaches the
# definition, so these stay above everything that calls them.
log() { echo "$(date -Is) $*"; }
set_local() {
  # set_local KEY VALUE — upsert into local.env (settings that survive updates).
  touch "$ETC/local.env"
  # Unchanged value: no write (the SD card is not rewritten every minute).
  grep -qxF "$1=$2" "$ETC/local.env" && return 0
  if grep -q "^$1=" "$ETC/local.env"; then sed -i "s|^$1=.*|$1=$2|" "$ETC/local.env"; else echo "$1=$2" >> "$ETC/local.env"; fi
}

# ── Media store (v2.2) ───────────────────────────────────────────────────────
# Every file the display's current playlist needs is kept on disk, named by
# its content hash and verified before use, so the screen plays through an
# outage. foyer-media-server.py serves the directory to the page on
# 127.0.0.1:8787. The sync runs in its own transient unit (systemd-run) so
# a long download never delays the minutely check-in.
MEDIA_DIR="$VAR/media"
MEDIA_STATE="$MEDIA_DIR/state.json"
FRAMES="$VAR/frames"

media_free_kb() { df -Pk "$MEDIA_DIR" 2>/dev/null | awk 'NR==2{v=$4} END{print (v==""?0:v)}'; }
media_total_kb() { df -Pk "$MEDIA_DIR" 2>/dev/null | awk 'NR==2{v=$2} END{print (v==""?0:v)}'; }

write_media_state() {
  # write_media_state VERSION TOTAL READY DOWNLOADING DYNAMIC MISSING...
  # DOWNLOADING_SHA and DOWNLOADING_BYTES (the file's full size) may be set
  # in the environment by the caller so the check-in can report progress.
  local version="$1" total="$2" ready="$3" downloading="$4" dynamic="$5"; shift 5
  local cached=""; [[ $# -eq 0 && -z "$downloading" ]] && cached="$version"
  local free_kb; free_kb="$(media_free_kb)"; local free_mb=$(( ${free_kb:-0} / 1024 ))
  local prev_stuck; prev_stuck="$(jq -r '.lastStuckRecoveryAt // empty' "$MEDIA_STATE" 2>/dev/null || true)"
  jq -n --arg version "$version" --arg cached "$cached" --argjson total "$total" --argjson ready "$ready" \
    --arg downloading "$downloading" --argjson dynamic "$dynamic" --argjson free "$free_mb" --arg stuck "$prev_stuck" \
    --arg dsha "${DOWNLOADING_SHA:-}" --arg dbytes "${DOWNLOADING_BYTES:-}" \
    '{version:$version, cachedVersion:(if $cached=="" then null else $cached end), mediaTotal:$total, mediaReady:$ready,
      mediaDownloading:(if $downloading=="" then null else $downloading end), mediaMissing:$ARGS.positional, dynamic:$dynamic,
      mediaDownloadingSha:(if $downloading=="" or $dsha=="" then null else $dsha end),
      mediaDownloadingTotal:(if $downloading=="" or $dbytes=="" then null else ($dbytes|tonumber) end),
      mediaFreeMb:$free, lastStuckRecoveryAt:(if $stuck=="" then null else $stuck end), updatedAt:(now|todate)}' \
    --args "$@" > "$MEDIA_STATE.tmp" && mv -f "$MEDIA_STATE.tmp" "$MEDIA_STATE"
}

sync_media() {
  # The media server runs as nobody: files must come out world-readable
  # whatever umask this was started under.
  umask 022
  mkdir -p "$MEDIA_DIR"; chmod 0755 "$MEDIA_DIR" 2>/dev/null || true
  local res url version manifest
  res="$(curl -fsS --max-time 20 "$FOYER_URL/api/display/$FOYER_DISPLAY_ID?resolve=1" 2>/dev/null)" || return 0
  url="$(echo "$res" | jq -r '.url // empty')"; version="$(echo "$res" | jq -r '.version // empty')"
  [[ -z "$url" || -z "$version" ]] && return 0
  manifest="$(curl -fsS --max-time 60 "$FOYER_URL$url" 2>/dev/null)" || return 0
  local dynamic; dynamic="$(echo "$manifest" | jq -c '((.slides|length) > 1) or any(.slides[]?; .resolvedMedia.bgVideoUrl != null)' 2>/dev/null || echo true)"
  local total=0 ready=0 missing=()
  while read -r sha ext bytes murl; do
    [[ -z "$sha" ]] && continue
    # The manifest is data, not instructions: only hash-shaped names, only
    # our own media hosts, only https.
    [[ "$sha" =~ ^[0-9a-f]{64}$ && "$ext" =~ ^[a-z0-9]{2,5}$ && "$bytes" =~ ^[0-9]+$ ]] || continue
    [[ "$murl" =~ ^/media/[^[:space:]]+$ || "$murl" =~ ^https://[A-Za-z0-9.-]+\.public\.blob\.vercel-storage\.com/ ]] || continue
    total=$((total + 1))
    local f="$MEDIA_DIR/$sha.$ext"
    if [[ -s "$f" ]]; then
      # Refresh the "last needed" mark once a day, not every minute (SD card).
      [[ -n "$(find "$f" -mtime +0 2>/dev/null)" ]] && touch "$f"
      ready=$((ready + 1)); continue
    fi
    # Keep at least 1 GB or 10 % of the disk free, whichever is larger.
    local avail total_kb reserve need
    avail="$(media_free_kb)"; total_kb="$(media_total_kb)"
    reserve=$(( ${total_kb:-0} / 10 )); (( reserve < 1048576 )) && reserve=1048576
    need=$(( bytes / 1024 + reserve ))
    if (( ${avail:-0} < need )); then missing+=("$murl (no space)"); continue; fi
    DOWNLOADING_SHA="$sha" DOWNLOADING_BYTES="$bytes" write_media_state "$version" "$total" "$ready" "$murl" "$dynamic" "${missing[@]}"
    local full="$murl"; [[ "$murl" == /* ]] && full="$FOYER_URL$murl"
    # https only, unless Foyer itself is plain http (a development server).
    local proto='=https'; [[ "$FOYER_URL" == http://* ]] && proto='=http,https'
    # A partial larger than the whole cannot be right: start over. One that
    # is already complete (the hash check was interrupted) skips the download.
    local have_part; have_part="$(stat -c %s "$f.part" 2>/dev/null || echo 0)"
    if (( bytes > 0 && have_part > bytes )); then rm -f "$f.part"; have_part=0; fi
    # Resumable (-C -): a dropped connection keeps the partial for the next
    # run, which continues where it stopped; only a complete file whose hash
    # is wrong is thrown away. The file is never in place until verified.
    if (( bytes > 0 && have_part == bytes )) || curl -fsSL --proto "$proto" --proto-redir "$proto" --max-time 3600 --speed-limit 1024 --speed-time 120 -C - -o "$f.part" "$full" 2>/dev/null; then
      if [[ "$(sha256sum "$f.part" | awk '{print $1}')" == "$sha" ]]; then
        chmod 0644 "$f.part"; mv -f "$f.part" "$f"; ready=$((ready + 1))
      else
        log "media: $murl downloaded but its hash is wrong; discarded"
        rm -f "$f.part"; missing+=("$murl (bad hash)")
      fi
    else
      local have; have="$(stat -c %s "$f.part" 2>/dev/null || echo 0)"
      log "media: $murl interrupted at $have of $bytes bytes; will resume"
      missing+=("$murl")
    fi
  done < <(echo "$manifest" | jq -r '.media[]? | select(.sha256 and .ext) | "\(.sha256) \(.ext) \(.bytes // 0) \(.url)"')
  # Files no manifest has needed for a month go (an override's month-long
  # video must not take the usual playlist's files with it, and vice versa);
  # partials nothing touched for three days go.
  find "$MEDIA_DIR" -maxdepth 1 -type f -name '*.part' -mtime +3 -delete 2>/dev/null || true
  while IFS= read -r f; do
    local base; base="$(basename "$f")"; base="${base%.*}"
    echo "$manifest" | jq -e --arg b "$base" 'any(.media[]?; .sha256 == $b)' >/dev/null 2>&1 || rm -f "$f"
  done < <(find "$MEDIA_DIR" -maxdepth 1 -type f ! -name 'state.json' ! -name '*.part' -mtime +30 2>/dev/null)
  write_media_state "$version" "$total" "$ready" "" "$dynamic" "${missing[@]}"
}

if [[ "${1:-}" == "--sync-media" ]]; then
  : "${FOYER_URL:?FOYER_URL is not set}"; : "${FOYER_DISPLAY_ID:?FOYER_DISPLAY_ID is not set}"
  sync_media; exit 0
fi

# --import-media FILE [SHA256]: put a file carried here by hand (USB stick,
# scp) into the store under its hash, so the screen never has to download
# it. The hash is computed here; when the expected one is given it must
# match. The store keeps it only if the current manifest wants it, same as
# a download; the next sync reports it ready.
if [[ "${1:-}" == "--import-media" ]]; then
  src="${2:-}"; want="${3:-}"
  [[ -f "$src" ]] || { echo "no such file: $src" >&2; exit 2; }
  umask 022; mkdir -p "$MEDIA_DIR"; chmod 0755 "$MEDIA_DIR" 2>/dev/null || true
  sha="$(sha256sum "$src" | awk '{print $1}')"
  if [[ -n "$want" && "$want" != "$sha" ]]; then echo "hash mismatch: file is $sha, expected $want; not imported" >&2; exit 3; fi
  ext="${src##*.}"; ext="${ext,,}"
  [[ "$ext" =~ ^[a-z0-9]{2,5}$ && "$ext" != "$src" ]] || { echo "the file needs an extension (for example .mp4)" >&2; exit 2; }
  dest="$MEDIA_DIR/$sha.$ext"
  if [[ -s "$dest" ]]; then echo "already in the store: $dest"; exit 0; fi
  cp "$src" "$dest.part" && chmod 0644 "$dest.part" && sync && mv -f "$dest.part" "$dest"
  echo "imported: $dest ($(stat -c %s "$dest") bytes)"
  # Let the sync re-count and report it ready right away.
  if [[ -n "${FOYER_URL:-}" && -n "${FOYER_DISPLAY_ID:-}" ]]; then sync_media || true; fi
  exit 0
fi

kick_media_sync() {
  # kick_media_sync [SERVER_VERSION]: sync when the playlist moved, when
  # files are still missing, or once an hour regardless; never a poll.
  command -v systemd-run >/dev/null || return 0
  local want="${1:-}" have="" missing="0" age=999999
  if [[ -s "$MEDIA_STATE" ]]; then
    have="$(jq -r '.version // empty' "$MEDIA_STATE" 2>/dev/null || true)"
    missing="$(jq -r '(.mediaMissing // []) | length' "$MEDIA_STATE" 2>/dev/null || echo 0)"
    age=$(( $(date +%s) - $(stat -c %Y "$MEDIA_STATE" 2>/dev/null || echo 0) ))
  fi
  if [[ -n "$want" && "$want" == "$have" && "$missing" == "0" && $age -lt 3600 ]]; then return 0; fi
  systemctl is-active --quiet foyer-media-sync.service 2>/dev/null && return 0
  systemd-run --quiet --collect --unit=foyer-media-sync -p Nice=10 -p IOSchedulingClass=idle \
    /usr/local/bin/foyer-agent.sh --sync-media >/dev/null 2>&1 || true
}

# Frame watchdog: a small screenshot every minute; the same bytes fifteen
# times in a row while the playlist is dynamic (several slides, or a video)
# means Chromium is stuck on one frame. Restart it, at most once per half
# hour; never reboot. Static content (one still slide) is never judged.
FRAME_SAMPLES=15
frame_watchdog() {
  [[ -s "$MEDIA_STATE" ]] || return 0
  [[ "$(jq -r 'if has("dynamic") then .dynamic else true end' "$MEDIA_STATE" 2>/dev/null)" == "true" ]] || return 0
  pgrep -f -- '--kiosk' >/dev/null 2>&1 || return 0
  local out="/tmp/foyer-frame.png"; rm -f "$out"
  if [[ -n "${wayland_sock:-}" ]] && command -v grim >/dev/null; then
    sudo -u "$FOYER_USER" env XDG_RUNTIME_DIR="$runtime_dir" WAYLAND_DISPLAY="$wayland_sock" grim -s 0.1 -t png "$out" 2>/dev/null || true
  fi
  [[ -s "$out" ]] || return 0
  local sum; sum="$(md5sum "$out" | awk '{print $1}')"
  echo "$(date +%s) $sum" >> "$FRAMES"; tail -n "$FRAME_SAMPLES" "$FRAMES" > "$FRAMES.tmp" && mv -f "$FRAMES.tmp" "$FRAMES"
  [[ "$(wc -l < "$FRAMES")" -ge "$FRAME_SAMPLES" ]] || return 0
  [[ "$(awk '{print $2}' "$FRAMES" | sort -u | wc -l)" -eq 1 ]] || return 0
  local last; last="$(jq -r '.lastStuckRecoveryAt // empty' "$MEDIA_STATE" 2>/dev/null || true)"
  if [[ -n "$last" ]] && (( $(date +%s) - $(date -d "$last" +%s 2>/dev/null || echo 0) < 1800 )); then return 0; fi
  # Two stuck recoveries in a row while Chromium runs on native Wayland
  # (a frozen window there is the one failure the launcher cannot see):
  # switch this device to XWayland, which the launcher reads on restart.
  local streak; streak="$(jq -r '.stuckStreak // 0' "$MEDIA_STATE" 2>/dev/null || echo 0)"
  if [[ -n "$last" ]] && (( $(date +%s) - $(date -d "$last" +%s 2>/dev/null || echo 0) > 7200 )); then streak=0; fi
  streak=$((streak + 1))
  if (( streak >= 2 )) && pgrep -f -- '--ozone-platform=wayland' >/dev/null 2>&1 && [[ "${FOYER_OZONE_WAYLAND:-auto}" != "0" ]]; then
    log "frame watchdog: second stuck frame in a row on native Wayland; forcing XWayland for this device"
    set_local FOYER_OZONE_WAYLAND 0
  fi
  log "frame watchdog: same frame for 15 minutes on dynamic content; restarting chromium"
  pkill -f -- '--kiosk' || true
  : > "$FRAMES"
  jq --arg t "$(date -Is)" --argjson n "$streak" '.lastStuckRecoveryAt = $t | .stuckStreak = $n' "$MEDIA_STATE" > "$MEDIA_STATE.tmp" 2>/dev/null && mv -f "$MEDIA_STATE.tmp" "$MEDIA_STATE"
}
: "${FOYER_URL:?FOYER_URL is not set}"
: "${FOYER_DISPLAY_ID:?FOYER_DISPLAY_ID is not set}"
FOYER_USER="${FOYER_USER:-pi}"
FOYER_ROTATE="${FOYER_ROTATE:-0}"

now_ms() { date +%s%3N; }

# The token never goes on a command line (argv is readable by every local
# user): curl reads the header from a root-only file.
HDR=""
if [[ -s "$ETC/agent.token" ]]; then
  HDR="$(mktemp -p /dev/shm foyer-hdr.XXXXXX 2>/dev/null || mktemp)"
  chmod 0600 "$HDR"
  printf 'Authorization: Bearer %s\n' "$(tr -d '[:space:]' < "$ETC/agent.token")" > "$HDR"
fi
trap '[[ -n "$HDR" ]] && rm -f "$HDR"' EXIT
enrolled() { [[ -n "$HDR" ]]; }

api() {
  # api METHOD PATH [curl args…]  — adds the bearer header when enrolled.
  local method="$1" path="$2"; shift 2
  if enrolled; then
    curl -fsS --max-time 20 -X "$method" "$FOYER_URL$path" -H "@$HDR" "$@"
  else
    curl -fsS --max-time 20 -X "$method" "$FOYER_URL$path" "$@"
  fi
}

# ── Vitals ───────────────────────────────────────────────────────────────────
hostname_v="$(hostname 2>/dev/null || echo unknown)"
ip_v="$(hostname -I 2>/dev/null | awk '{print $1}')"
model_v="$(tr -d '\0' 2>/dev/null < /proc/device-tree/model || echo '')"
os_v="$(. /etc/os-release 2>/dev/null && echo "${PRETTY_NAME:-}")"
uptime_v="$(awk '{print int($1)}' /proc/uptime 2>/dev/null || echo 0)"
temp_raw="$(cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null || echo '')"
temp_v=""; [[ -n "$temp_raw" ]] && temp_v="$(awk -v t="$temp_raw" 'BEGIN{printf "%.1f", t/1000}')"
mem_v="$(free 2>/dev/null | awk '/^Mem:/{printf "%.0f", ($3/$2)*100}')"
disk_v="$(df -P / 2>/dev/null | awk 'NR==2{gsub("%","",$5); print $5}')"
throttled_v="$(vcgencmd get_throttled 2>/dev/null | sed 's/throttled=//' || echo '')"
if pgrep -f -- '--kiosk' >/dev/null 2>&1; then chromium_v=true; else chromium_v=false; fi
chromium_ver="$("${FOYER_CHROMIUM:-chromium}" --version 2>/dev/null | grep -oE '[0-9]+(\.[0-9]+)+' | head -1 || true)"

# Network: which interface carries the default route, and how it is doing.
iface="$(ip route show default 2>/dev/null | awk '/default/{print $5; exit}')"
link_v="other"; ssid_v=""; signal_v=""
if [[ -n "$iface" ]]; then
  if [[ -d "/sys/class/net/$iface/wireless" ]]; then
    link_v="wifi"
    ssid_v="$(iw dev "$iface" link 2>/dev/null | awk -F': ' '/SSID/{print $2; exit}')"
    signal_v="$(iw dev "$iface" link 2>/dev/null | awk '/signal:/{print $2; exit}')"
  else
    link_v="ethernet"
  fi
fi
gateway="$(ip route show default 2>/dev/null | awk '/default/{print $3; exit}')"
gateway_ms=""; loss_v=""
if [[ -n "$gateway" ]]; then
  pg="$(ping -c 5 -i 0.2 -W 1 "$gateway" 2>/dev/null | tail -2)"
  loss_v="$(echo "$pg" | grep -oE '[0-9]+% packet loss' | grep -oE '^[0-9]+')"
  gateway_ms="$(echo "$pg" | awk -F'/' '/rtt|round-trip/{print $5}')"
fi
foyer_host="$(echo "$FOYER_URL" | sed -E 's#^https?://##; s#/.*##')"
# DNS first, before ping has warmed the resolver cache for the same name:
# how long the resolver takes for Foyer's host (ms).
dns_ms=""
if command -v getent >/dev/null; then
  t0=$(date +%s%3N); getent hosts "$foyer_host" >/dev/null 2>&1 && dns_ms=$(( $(date +%s%3N) - t0 ))
fi
foyer_ms="$(ping -c 3 -i 0.2 -W 2 "$foyer_host" 2>/dev/null | awk -F'/' '/rtt|round-trip/{print $5}')"
tailscale_ip="$(tailscale ip -4 2>/dev/null | head -1 || true)"
resolution_v=""
if command -v wlr-randr >/dev/null; then
  user_uid="$(id -u "$FOYER_USER" 2>/dev/null || echo 1000)"
  rd="/run/user/$user_uid"; ws="$(ls "$rd" 2>/dev/null | grep -m1 '^wayland-[0-9]*$' || true)"
  [[ -n "$ws" ]] && resolution_v="$(sudo -u "$FOYER_USER" env XDG_RUNTIME_DIR="$rd" WAYLAND_DISPLAY="$ws" wlr-randr 2>/dev/null | awk '/current/{print $1; exit}')"
fi

payload="$(jq -n \
  --arg agentVersion "$AGENT_VERSION" --arg hostname "$hostname_v" --arg ip "$ip_v" \
  --arg model "$model_v" --arg os "$os_v" --arg uptimeSec "$uptime_v" --arg cpuTempC "$temp_v" \
  --arg memUsedPct "$mem_v" --arg diskUsedPct "$disk_v" --arg throttled "$throttled_v" \
  --argjson chromiumRunning "$chromium_v" --arg chromiumVersion "$chromium_ver" \
  --arg linkType "$link_v" --arg ssid "$ssid_v" --arg signalDbm "$signal_v" \
  --arg tailscaleIp "$tailscale_ip" --arg rotation "$FOYER_ROTATE" --arg resolution "$resolution_v" \
  --arg gatewayMs "$gateway_ms" --arg foyerMs "$foyer_ms" --arg lossPct "$loss_v" --arg dnsMs "$dns_ms" \
  '{agentVersion:$agentVersion, dnsMs:($dnsMs|tonumber? // null), hostname:$hostname, ip:$ip, model:$model, os:$os,
    uptimeSec:($uptimeSec|tonumber? // 0), cpuTempC:($cpuTempC|tonumber? // null),
    memUsedPct:($memUsedPct|tonumber? // null), diskUsedPct:($diskUsedPct|tonumber? // null),
    throttled:$throttled, chromiumRunning:$chromiumRunning, chromiumVersion:$chromiumVersion,
    linkType:$linkType, ssid:$ssid, signalDbm:($signalDbm|tonumber? // null),
    tailscaleIp:$tailscaleIp, rotation:($rotation|tonumber? // null), resolution:$resolution,
    gatewayMs:($gatewayMs|tonumber? // null), foyerMs:($foyerMs|tonumber? // null),
    lossPct:($lossPct|tonumber? // null)}')"

# The CEC timer's last result rides along (see foyer-cec.sh).
if [[ -s "$VAR/cec.state" ]]; then
  payload="$(jq -cn --argjson p "$payload" --slurpfile c "$VAR/cec.state" '$p + ($c[0] | {cecLastAction, cecLastAt, cecLastOk, cecError} | with_entries(select(.value != null)))' 2>/dev/null || echo "$payload")"
fi

# Media store state rides along (see sync_media), with the bytes of the
# file being downloaded right now (the partial's size) for the dashboard.
if [[ -s "$MEDIA_STATE" ]]; then
  dl_sha="$(jq -r '.mediaDownloadingSha // empty' "$MEDIA_STATE" 2>/dev/null || true)"
  dl_have=""
  if [[ -n "$dl_sha" ]]; then
    dl_part="$(ls "$MEDIA_DIR/$dl_sha".*.part 2>/dev/null | head -1 || true)"
    [[ -n "$dl_part" ]] && dl_have="$(stat -c %s "$dl_part" 2>/dev/null || echo 0)"
  fi
  payload="$(jq -cn --argjson p "$payload" --slurpfile m "$MEDIA_STATE" --arg have "$dl_have" \
    '$p + ($m[0] | {cachedVersion, mediaReady, mediaTotal, mediaMissing, mediaDownloading, mediaDownloadingTotal, mediaFreeMb, lastStuckRecoveryAt} | with_entries(select(.value != null)))
       + (if $have == "" then {} else {mediaDownloadingBytes: ($have|tonumber)} end)' 2>/dev/null || echo "$payload")"
fi

# ── Journal and acks ─────────────────────────────────────────────────────────
journal() { echo "$(date +%s) $1 $2 $3" >> "$JOURNAL"; tail -n 400 "$JOURNAL" > "$JOURNAL.tmp" 2>/dev/null && mv "$JOURNAL.tmp" "$JOURNAL"; }
last_state() { awk -v id="$1" '$2==id{s=$4} END{print s}' "$JOURNAL" 2>/dev/null; }
ack() {
  # ack ID STATE [RESULT]
  enrolled || return 0
  local body
  body="$(jq -n --arg id "$1" --arg state "$2" --arg result "${3:-}" '{id:$id, state:$state} + (if $result != "" then {result:$result} else {} end)')"
  api POST /api/agent/ack -H 'Content-Type: application/json' --data "$body" >/dev/null 2>&1 || log "ack $2 for $1 failed"
}

# A reboot or update cuts the connection before "done" can be sent. On the
# first run after a boot, settle journal entries left in "running".
reconcile() {
  enrolled || return 0
  [[ -f "$JOURNAL" ]] || return 0
  local boot_epoch; boot_epoch=$(( $(date +%s) - uptime_v ))
  awk '{print $2}' "$JOURNAL" | sort -u | while read -r id; do
    [[ -z "$id" ]] && continue
    [[ "$(last_state "$id")" == "running" ]] || continue
    local ts type; ts="$(awk -v id="$id" '$2==id && $4=="running"{t=$1} END{print t}' "$JOURNAL")"
    type="$(awk -v id="$id" '$2==id{t=$3} END{print t}' "$JOURNAL")"
    if [[ "$type" == "reboot" || "$type" == "update" ]] && [[ "$boot_epoch" -gt "$ts" ]]; then
      journal "$id" "$type" done; ack "$id" done "completed; rebooted at $(date -d @"$boot_epoch" -Is 2>/dev/null || echo "$boot_epoch")"
    elif [[ $(( $(date +%s) - ts )) -gt 1800 ]]; then
      journal "$id" "$type" failed; ack "$id" failed "no result after restart"
    fi
  done
}
reconcile

# ── Check in ─────────────────────────────────────────────────────────────────
if enrolled; then
  reply="$(api POST /api/agent/checkin -H 'Content-Type: application/json' --data "$payload" 2>/dev/null)" || {
    log "check-in failed (network, server, or token refused)"; exit 1
  }
  cmd_id="$(echo "$reply" | jq -r '.command.id // empty' 2>/dev/null || true)"
  cmd_type="$(echo "$reply" | jq -r '.command.type // empty' 2>/dev/null || true)"
  cmd_args="$(echo "$reply" | jq -c '.command.args // {}' 2>/dev/null || echo '{}')"
else
  reply="$(api POST "/api/display/$FOYER_DISPLAY_ID/agent" -H 'Content-Type: application/json' --data "$payload" 2>/dev/null)" || {
    log "check-in failed (network or server)"; exit 1
  }
  cmd_id=""
  cmd_type="$(echo "$reply" | jq -r '.command // empty' 2>/dev/null || true)"
  cmd_args="$(echo "$reply" | jq -c '{code: (.code // empty)}' 2>/dev/null || echo '{}')"
fi
# Device settings from the dashboard travel in the reply; they live in
# local.env so updates never lose them.
if enrolled; then
  cfg="$(echo "$reply" | jq -c '.config // {}' 2>/dev/null || echo '{}')"
  m="$(echo "$cfg" | jq -r 'if .maintenance == true then "1" else "0" end')"; set_local FOYER_MAINTENANCE "$m"
  if [[ "$(echo "$cfg" | jq -r '.cec.enabled // false')" == "true" ]]; then
    on="$(echo "$cfg" | jq -r '.cec.on // empty')"; off="$(echo "$cfg" | jq -r '.cec.off // empty')"
    if [[ "$on" =~ ^[0-2][0-9]:[0-5][0-9]$ && "$off" =~ ^[0-2][0-9]:[0-5][0-9]$ ]]; then
      set_local FOYER_CEC_ENABLED 1; set_local FOYER_CEC_ON "$on"; set_local FOYER_CEC_OFF "$off"
    fi
  else
    set_local FOYER_CEC_ENABLED 0
  fi
fi
kick_media_sync "$(echo "$reply" | jq -r '.version // empty' 2>/dev/null || true)"

user_uid="$(id -u "$FOYER_USER" 2>/dev/null || echo 1000)"
runtime_dir="/run/user/$user_uid"
wayland_sock="$(ls "$runtime_dir" 2>/dev/null | grep -m1 '^wayland-[0-9]*$' || true)"
frame_watchdog

[[ -z "$cmd_type" ]] && exit 0

# Dedupe: a command id already past "received" is never run twice.
if [[ -n "$cmd_id" ]]; then
  case "$(last_state "$cmd_id")" in
    running|done|failed) log "command $cmd_id already handled ($(last_state "$cmd_id"))"; ack "$cmd_id" done "already handled"; exit 0 ;;
    received) log "command $cmd_id was received but never ran (power cut?); running it now" ;;
  esac
  journal "$cmd_id" "$cmd_type" received; ack "$cmd_id" received
fi
log "command: $cmd_type ${cmd_id:+($cmd_id)}"

finish() {
  # finish STATE [RESULT]
  [[ -n "$cmd_id" ]] && { journal "$cmd_id" "$cmd_type" "$1"; ack "$cmd_id" "$1" "${2:-}"; }
  log "$cmd_type: $1 ${2:-}"
}
start() { [[ -n "$cmd_id" ]] && { journal "$cmd_id" "$cmd_type" running; ack "$cmd_id" running; }; }

take_screenshot() {
  local out="/tmp/foyer-screenshot.jpg"
  rm -f "$out"
  if [[ -n "$wayland_sock" ]] && command -v grim >/dev/null; then
    sudo -u "$FOYER_USER" env XDG_RUNTIME_DIR="$runtime_dir" WAYLAND_DISPLAY="$wayland_sock" \
      grim -s 0.5 -t jpeg -q 70 "$out" 2>/dev/null || true
  fi
  if [[ ! -s "$out" ]] && command -v scrot >/dev/null; then
    sudo -u "$FOYER_USER" env DISPLAY=:0 XAUTHORITY="$(getent passwd "$FOYER_USER" | cut -d: -f6)/.Xauthority" \
      scrot -q 70 -o "$out" 2>/dev/null || true
  fi
  [[ -s "$out" ]] || { finish failed "capture produced no image (grim/scrot)"; return; }
  local path="/api/display/$FOYER_DISPLAY_ID/screenshot"; enrolled && path="/api/agent/screenshot"
  if api POST "$path" -H 'Content-Type: image/jpeg' --data-binary "@$out" >/dev/null; then finish done "uploaded"; else finish failed "upload failed"; fi
}

apply_rotation() {
  local deg="$1"
  if [[ -n "$wayland_sock" ]] && command -v wlr-randr >/dev/null; then
    local out; out="$(sudo -u "$FOYER_USER" env XDG_RUNTIME_DIR="$runtime_dir" WAYLAND_DISPLAY="$wayland_sock" wlr-randr 2>/dev/null | awk '/^[A-Za-z]/{print $1; exit}')"
    [[ -n "$out" ]] && sudo -u "$FOYER_USER" env XDG_RUNTIME_DIR="$runtime_dir" WAYLAND_DISPLAY="$wayland_sock" wlr-randr --output "$out" --transform "$deg" >/dev/null 2>&1
  fi
}

do_enroll() {
  local code="$1"
  [[ -z "$code" ]] && { finish failed "no code"; return; }
  local body resp
  body="$(jq -n --arg code "$code" --arg hostname "$hostname_v" --arg model "$model_v" --arg agentVersion "$AGENT_VERSION" '{code:$code, hostname:$hostname, model:$model, agentVersion:$agentVersion}')"
  resp="$(curl -fsS --max-time 20 -X POST "$FOYER_URL/api/enroll" -H 'Content-Type: application/json' --data "$body" 2>/dev/null)" || { finish failed "enrollment refused (code unknown, used or expired)"; return; }
  local dev tok key pub
  dev="$(echo "$resp" | jq -r '.deviceId // empty')"; tok="$(echo "$resp" | jq -r '.agentToken // empty')"
  key="$(echo "$resp" | jq -r '.playerKey // empty')"; pub="$(echo "$resp" | jq -r '.releasePublicKey // empty')"
  [[ -z "$dev" || -z "$tok" || -z "$key" ]] && { finish failed "enrollment reply incomplete"; return; }
  ( umask 077; printf '%s\n' "$tok" > "$ETC/agent.token" )
  # The kiosk launcher runs as the desktop user and needs the player key.
  printf '%s\n' "$key" > "$ETC/player.key"; chown "root:$FOYER_USER" "$ETC/player.key"; chmod 0640 "$ETC/player.key"
  [[ -n "$pub" ]] && printf '%s' "$pub" > "$ETC/release.pub"
  if grep -q '^FOYER_DEVICE_ID=' "$ETC/foyer.env"; then sed -i "s|^FOYER_DEVICE_ID=.*|FOYER_DEVICE_ID=$dev|" "$ETC/foyer.env"; else echo "FOYER_DEVICE_ID=$dev" >> "$ETC/foyer.env"; fi
  log "enrolled as device $dev; restarting the player on its keyed URL"
  pkill -f -- '--kiosk' || true
  finish done "enrolled"
}

do_update() {
  enrolled || { finish failed "updates need enrollment (signed releases only)"; return; }
  [[ -s "$ETC/release.pub" ]] || { finish failed "no release public key on this device; re-enrol"; return; }
  command -v openssl >/dev/null || { finish failed "openssl missing"; return; }
  local tmp; tmp="$(mktemp -d)"
  local rel; rel="$(curl -fsS --max-time 30 "$FOYER_URL/api/pi/release" 2>/dev/null)" || { finish failed "release manifest unavailable"; rm -rf "$tmp"; return; }
  echo "$rel" | jq -r '.manifest' | tr -d '\n' > "$tmp/release.json"
  echo "$rel" | jq -r '.signature' | base64 -d > "$tmp/release.sig" 2>/dev/null
  if ! openssl pkeyutl -verify -pubin -inkey "$ETC/release.pub" -rawin -in "$tmp/release.json" -sigfile "$tmp/release.sig" >/dev/null 2>&1; then
    finish failed "release signature did not verify"; rm -rf "$tmp"; return
  fi
  local want have; want="$(echo "$cmd_args" | jq -r '.version // empty')"; have="$(jq -r '.version' "$tmp/release.json")"
  if [[ -n "$want" && "$want" != "$have" ]]; then finish failed "server offers $have, command asked for $want"; rm -rf "$tmp"; return; fi
  if [[ "$have" == "$AGENT_VERSION" && -z "$want" ]]; then finish done "already on $have"; rm -rf "$tmp"; return; fi
  # Never step backwards unless the admin named the version explicitly.
  if [[ -z "$want" && "$(printf '%s\n%s\n' "$AGENT_VERSION" "$have" | sort -V | tail -1)" != "$have" ]]; then
    finish failed "refusing to downgrade from $AGENT_VERSION to $have"; rm -rf "$tmp"; return
  fi
  start
  local ok=1
  while IFS=$'\t' read -r fpath fsha; do
    local name; name="$(basename "$fpath")"
    curl -fsSL --max-time 60 "$FOYER_URL$fpath" -o "$tmp/$name" || { ok=0; break; }
    local got; got="$(sha256sum "$tmp/$name" | awk '{print $1}')"
    [[ "$got" == "$fsha" ]] || { log "hash mismatch for $fpath"; ok=0; break; }
  done < <(jq -r '.files[] | "\(.path)\t\(.sha256)"' "$tmp/release.json")
  [[ $ok -eq 1 ]] || { finish failed "download or hash check failed"; rm -rf "$tmp"; return; }
  # Install atomically: stage on the destination filesystem so mv is a
  # rename (new inode, so the running copy of this script is unaffected,
  # and a power cut leaves either the old or the new file, never neither).
  local stage
  stage="$(mktemp -p /usr/local/bin .foyer-stage.XXXXXX)" || { finish failed "cannot stage in /usr/local/bin"; rm -rf "$tmp"; return; }
  if ! { cp "$tmp/foyer-agent.sh" "$stage" && chmod 0755 "$stage" && mv -f "$stage" /usr/local/bin/foyer-agent.sh; }; then
    finish failed "installing the agent failed (disk full?)"; rm -rf "$tmp" "$stage"; return
  fi
  if [[ -s "$tmp/foyer-cec.sh" ]]; then
    stage="$(mktemp -p /usr/local/bin .foyer-stage.XXXXXX)" && cp "$tmp/foyer-cec.sh" "$stage" && chmod 0755 "$stage" && mv -f "$stage" /usr/local/bin/foyer-cec.sh || log "cec script install failed"
  fi
  if [[ -s "$tmp/foyer-media-server.py" ]]; then
    stage="$(mktemp -p /usr/local/bin .foyer-stage.XXXXXX)" && cp "$tmp/foyer-media-server.py" "$stage" && chmod 0755 "$stage" && mv -f "$stage" /usr/local/bin/foyer-media-server.py || log "media server install failed"
  fi
  if [[ -s "$tmp/foyer-player.py" ]]; then
    stage="$(mktemp -p /usr/local/bin .foyer-stage.XXXXXX)" && cp "$tmp/foyer-player.py" "$stage" && chmod 0755 "$stage" && mv -f "$stage" /usr/local/bin/foyer-player.py || log "video player install failed"
  fi
  stage="$(mktemp -p /usr/local/bin .foyer-stage.XXXXXX)" || { finish failed "agent installed, installer staging failed"; rm -rf "$tmp"; return; }
  if ! { cp "$tmp/install.sh" "$stage" && chmod 0755 "$stage" && mv -f "$stage" /usr/local/bin/foyer-install.sh; }; then
    finish failed "agent installed, installer copy failed"; rm -rf "$tmp" "$stage"; return
  fi
  # Refresh the kiosk launcher and units from the new installer; it reads
  # foyer.env and never rewrites identity, tokens or local.env.
  bash /usr/local/bin/foyer-install.sh --agent-only >/tmp/foyer-update.log 2>&1 || log "installer refresh reported a problem (see /tmp/foyer-update.log)"
  rm -rf "$tmp"
  finish done "updated to $have"
}

case "$cmd_type" in
  reboot)
    start; log "rebooting"; sleep 1; systemctl reboot ;;
  reload)
    start
    if pkill -f -- '--kiosk'; then finish done "chromium restarted"; else finish failed "no chromium process found"; fi ;;
  screenshot)
    start; take_screenshot ;;
  rotate)
    deg="$(echo "$cmd_args" | jq -r '.degrees // empty')"
    case "$deg" in 0|90|180|270) start; set_local FOYER_ROTATE "$deg"; apply_rotation "$deg"; finish done "rotation $deg" ;; *) finish failed "bad degrees '$deg'" ;; esac ;;
  update)
    do_update ;;
  enroll)
    # Not yet enrolled: first enrolment. Already enrolled: a re-enrolment
    # code from the admin rotates this device's credentials.
    start; do_enroll "$(echo "$cmd_args" | jq -r '.code // empty')" ;;
  *)
    finish failed "unknown command '$cmd_type'" ;;
esac
exit 0
