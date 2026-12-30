#!/usr/bin/env bash
#
# Foyer kiosk installer for Raspberry Pi (v2.3)
# ==========================================
#
# Turns a Raspberry Pi running Raspberry Pi OS 64-bit (Lite or Desktop,
# Bookworm or newer) into a fullscreen signage player for one Foyer display,
# enrols it as a device with its own credentials, and installs the agent
# that reports the Pi's health and carries out remote commands.
#
# Usage (run on the Pi, from the Displays page "Set up a Raspberry Pi"):
#
#   curl -fsSL https://YOUR-FOYER-HOST/pi/install.sh | sudo bash -s -- \
#     --url https://YOUR-FOYER-HOST --enroll ABCD-2345 [--rotate 90] [--tailscale] [--reboot]
#
# Options:
#   --url URL          Foyer base URL (no trailing slash)
#   --enroll CODE      One-time enrollment code from the Displays page (15 minutes, single use)
#   --display UUID     Legacy: install against a display id without enrolling (the agent then
#                      waits for an enrollment code handed over from the Displays page)
#   --rotate DEG       Screen rotation: 90 (default), 270, 180, or 0 for landscape. Kept in
#                      /etc/foyer/local.env and never touched by updates.
#   --user NAME        Desktop user that auto-logs in (default: the user who ran sudo, or "pi")
#   --hostname NAME    Optional: set the Pi's hostname (e.g. foyer-lobby)
#   --tailscale        Join your Tailscale tailnet. The auth key is read from the terminal
#                      (hidden) or from --tailscale-key-file; it is never put on the command
#                      line, in logs, or kept on disk.
#   --tailscale-key-file PATH
#   --agent-only       Only (re)install the agent, launcher and units; keep identity,
#                      credentials and local settings exactly as they are
#   --reboot           Reboot when done
#
# What it does:
#   1. Installs Chromium, wlr-randr, grim, jq, curl, iw (and labwc + seatd on Lite).
#   2. Enrols with the code: writes /etc/foyer/foyer.env (URL, display, device), the
#      agent token and player key, and the release signing public key.
#   3. Installs /usr/local/bin/foyer-kiosk.sh and hooks it into the session autostart.
#   4. Lite: console auto-login on tty1 that execs labwc. Desktop: auto-login to the
#      desktop. Both: screen blanking off.
#   5. Installs the agent as a systemd timer (every 60 s).
#   6. Adds a weekly 4 AM reboot (Mondays).
#
# Re-running with --agent-only is what the agent's "update" does; it changes no settings.

set -euo pipefail

FOYER_URL=""
DISPLAY_ID=""
ENROLL_CODE=""
ROTATE=""
KIOSK_USER="${SUDO_USER:-pi}"
NEW_HOSTNAME=""
AGENT_ONLY=0
DO_REBOOT=0
TAILSCALE=0
TAILSCALE_KEY_FILE=""
ETC=/etc/foyer

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) FOYER_URL="${2%/}"; shift 2 ;;
    --display) DISPLAY_ID="$2"; shift 2 ;;
    --enroll) ENROLL_CODE="$2"; shift 2 ;;
    --rotate) ROTATE="$2"; shift 2 ;;
    --user) KIOSK_USER="$2"; shift 2 ;;
    --hostname) NEW_HOSTNAME="$2"; shift 2 ;;
    --tailscale) TAILSCALE=1; shift ;;
    --tailscale-key-file) TAILSCALE=1; TAILSCALE_KEY_FILE="$2"; shift 2 ;;
    --agent-only) AGENT_ONLY=1; shift ;;
    --reboot) DO_REBOOT=1; shift ;;
    -h|--help) sed -n '2,45p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo." >&2; exit 1
fi

# --agent-only reads the existing identity and changes no settings.
if [[ $AGENT_ONLY -eq 1 ]]; then
  # shellcheck disable=SC1091
  [[ -f "$ETC/foyer.env" ]] && source "$ETC/foyer.env"
  FOYER_URL="${FOYER_URL:-}"; DISPLAY_ID="${FOYER_DISPLAY_ID:-$DISPLAY_ID}"; KIOSK_USER="${FOYER_USER:-$KIOSK_USER}"
fi
if [[ -z "$FOYER_URL" ]]; then
  echo "--url is required." >&2; exit 1
fi
if [[ $AGENT_ONLY -eq 0 && -z "$ENROLL_CODE" && -z "$DISPLAY_ID" ]]; then
  echo "Give --enroll CODE (from the Displays page) or, for a legacy install, --display UUID." >&2; exit 1
fi
if [[ -n "$DISPLAY_ID" ]] && ! [[ "$DISPLAY_ID" =~ ^[0-9a-fA-F-]{36}$ ]]; then
  echo "--display should be the display UUID (36 characters)." >&2; exit 1
fi
if [[ -n "$ROTATE" ]] && ! [[ "$ROTATE" =~ ^(0|90|180|270)$ ]]; then
  echo "--rotate must be 0, 90, 180 or 270." >&2; exit 1
fi
if ! id "$KIOSK_USER" >/dev/null 2>&1; then
  echo "User '$KIOSK_USER' does not exist. Pass --user." >&2; exit 1
fi

KIOSK_HOME="$(getent passwd "$KIOSK_USER" | cut -d: -f6)"
say() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
as_user() { sudo -u "$KIOSK_USER" -H "$@"; }

# Desktop edition ships lightdm; Lite does not. On Lite we bring our own
# compositor (labwc) and start it from the console.
if dpkg -s lightdm >/dev/null 2>&1; then EDITION=desktop; else EDITION=lite; fi

# ── 1. Packages ──────────────────────────────────────────────────────────────
if [[ $AGENT_ONLY -eq 0 ]]; then
say "Installing packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
# Chromium is "chromium" on Trixie and "chromium-browser" on Bookworm.
apt-get install -y -qq --no-install-recommends curl jq wlr-randr grim iw cec-utils >/dev/null || true
# The video player (foyer-player.py) uses mpv; off unless FOYER_PLAYER=1.
apt-get install -y -qq --no-install-recommends mpv >/dev/null 2>&1 || true
apt-get install -y -qq --no-install-recommends chromium >/dev/null 2>&1 \
  || apt-get install -y -qq --no-install-recommends chromium-browser >/dev/null
# X11 fallbacks (harmless if the session is Wayland).
apt-get install -y -qq --no-install-recommends x11-xserver-utils scrot unclutter >/dev/null 2>&1 || true
if [[ "$EDITION" == "lite" ]]; then
  # Minimal Wayland stack: labwc (wlroots compositor — supports wlr-randr
  # rotation and grim screenshots), seatd for seat/DRM access, a font.
  apt-get install -y -qq --no-install-recommends labwc seatd fonts-dejavu-core >/dev/null
  systemctl enable --now seatd >/dev/null 2>&1 || true
  for g in video render input seat tty; do usermod -aG "$g" "$KIOSK_USER" 2>/dev/null || true; done
fi

fi # packages (skipped on --agent-only: an update must not run apt)

CHROMIUM_BIN="$(command -v chromium || command -v chromium-browser || true)"
if [[ -z "$CHROMIUM_BIN" ]]; then
  echo "Chromium did not install; check apt output." >&2; exit 1
fi

# ── 2. Identity, enrollment, local settings ─────────────────────────────────
install -d -m 0755 "$ETC"
if [[ $AGENT_ONLY -eq 0 ]]; then
  DEVICE_ID=""
  DISPLAY_NAME=""
  if [[ -n "$ENROLL_CODE" ]]; then
    say "Enrolling this Pi"
    hn="$(hostname)"; [[ -n "$NEW_HOSTNAME" ]] && hn="$NEW_HOSTNAME"
    model="$(tr -d '\0' 2>/dev/null < /proc/device-tree/model || echo '')"
    body="$(jq -n --arg code "$ENROLL_CODE" --arg hostname "$hn" --arg model "$model" --arg agentVersion "installer" \
      '{code:$code, hostname:$hostname, model:$model, agentVersion:$agentVersion}')"
    resp="$(curl -fsS --max-time 30 -X POST "$FOYER_URL/api/enroll" -H 'Content-Type: application/json' --data "$body")" || {
      echo "Enrollment was refused: the code is unknown, already used, or older than 15 minutes. Generate a new one on the Displays page." >&2; exit 1
    }
    DISPLAY_ID="$(echo "$resp" | jq -r '.displayId // empty')"
    DEVICE_ID="$(echo "$resp" | jq -r '.deviceId // empty')"
    DISPLAY_NAME="$(echo "$resp" | jq -r '.displayName // empty')"
    tok="$(echo "$resp" | jq -r '.agentToken // empty')"
    key="$(echo "$resp" | jq -r '.playerKey // empty')"
    pub="$(echo "$resp" | jq -r '.releasePublicKey // empty')"
    if [[ -z "$DISPLAY_ID" || -z "$DEVICE_ID" || -z "$tok" || -z "$key" ]]; then
      echo "Enrollment reply was incomplete." >&2; exit 1
    fi
    ( umask 077; printf '%s\n' "$tok" > "$ETC/agent.token" )
    # The kiosk launcher runs as the desktop user and needs the player key.
    printf '%s\n' "$key" > "$ETC/player.key"; chown "root:$KIOSK_USER" "$ETC/player.key"; chmod 0640 "$ETC/player.key"
    [[ -n "$pub" ]] && printf '%s' "$pub" > "$ETC/release.pub"
    unset tok key resp body
    echo "Enrolled as device $DEVICE_ID for \"$DISPLAY_NAME\"."
  fi
  say "Writing $ETC/foyer.env"
  cat > "$ETC/foyer.env" <<ENV
# Written by install.sh at enrollment. Identity only; device settings live in local.env.
FOYER_URL=$FOYER_URL
FOYER_DISPLAY_ID=$DISPLAY_ID
FOYER_DEVICE_ID=$DEVICE_ID
FOYER_USER=$KIOSK_USER
FOYER_CHROMIUM=$CHROMIUM_BIN
ENV
  chmod 0644 "$ETC/foyer.env"
  # local.env: settings that must survive every update. Created once; later
  # changes come from the agent (rotate command) or by hand.
  if [[ ! -f "$ETC/local.env" ]]; then
    cat > "$ETC/local.env" <<ENV
# Device settings. Never rewritten by updates; edit and reboot to change.
FOYER_ROTATE=${ROTATE:-90}
ENV
  elif [[ -n "$ROTATE" ]]; then
    if grep -q '^FOYER_ROTATE=' "$ETC/local.env"; then sed -i "s|^FOYER_ROTATE=.*|FOYER_ROTATE=$ROTATE|" "$ETC/local.env"; else echo "FOYER_ROTATE=$ROTATE" >> "$ETC/local.env"; fi
  fi
  chmod 0644 "$ETC/local.env"
else
  # Keep the recorded Chromium path fresh on --agent-only (a distro upgrade can move it).
  if [[ -f "$ETC/foyer.env" ]] && ! grep -q "^FOYER_CHROMIUM=$CHROMIUM_BIN$" "$ETC/foyer.env"; then
    sed -i "s|^FOYER_CHROMIUM=.*|FOYER_CHROMIUM=$CHROMIUM_BIN|" "$ETC/foyer.env"
  fi
fi

if [[ -n "$NEW_HOSTNAME" && $AGENT_ONLY -eq 0 ]]; then
  say "Setting hostname to $NEW_HOSTNAME"
  hostnamectl set-hostname "$NEW_HOSTNAME" || true
  sed -i "s/127.0.1.1.*/127.0.1.1\t$NEW_HOSTNAME/" /etc/hosts || true
fi

# ── 3. Kiosk launcher ────────────────────────────────────────────────────────
say "Installing kiosk launcher"
# Written to a staging file and moved into place: the running launcher is
# a bash loop reading this very file, and truncating it under bash would
# crash it (then Chromium would not be restarted on its next exit).
cat > /usr/local/bin/.foyer-kiosk.sh.new <<'EOF'
#!/usr/bin/env bash
# Launched by the desktop session autostart. Rotates the output, then keeps
# Chromium running in kiosk mode on the display URL. If Chromium exits (a
# crash, or the agent killing it for a "reload"), it comes straight back.
set -u
source /etc/foyer/foyer.env
[[ -f /etc/foyer/local.env ]] && source /etc/foyer/local.env
# Enrolled devices load the keyed URL (the page strips the key from the
# address bar at once); the key is low privilege and device-specific.
URL="$FOYER_URL/display/$FOYER_DISPLAY_ID"
if [[ -r /etc/foyer/player.key ]]; then
  PK="$(tr -d '[:space:]' < /etc/foyer/player.key)"
  [[ -n "$PK" ]] && URL="$FOYER_URL/display/$FOYER_DISPLAY_ID/k/$PK"
fi
LOG=/tmp/foyer-kiosk.log

# A 4K TV asks a Pi 4 for 4K at 30 Hz, which shows every other frame of a 60 fps
# video and gives Chromium four times the pixels to draw. Run it at 1080p 60 Hz
# and let the TV scale up. Only a mode the TV lists is ever set; anything else
# stays as it is. FOYER_OUTPUT_MODE=native in local.env keeps the TV's own mode.
# The rotation is applied first, by itself, so it holds even if this fails.
set_mode() { # set_mode OUTPUT DEGREES
  [[ "${FOYER_OUTPUT_MODE:-1080p60}" == "native" ]] && return 0
  local hz
  # The refresh rate exactly as listed (60 or 59.94), or wlr-randr refuses it.
  # Nothing is printed when a 1080p mode near 60 Hz is already in use.
  hz="$(wlr-randr 2>/dev/null | awk -v out="$1" '
    /^[^ \t]/ { mine = ($1 == out); next }
    mine && $1 == "1920x1080" && $3 >= 59 && $3 <= 60.5 { if (/current/) set = 1; if ($3 + 0 > best + 0) best = $3 }
    END { if (!set && best) print best }')"
  [[ -n "$hz" ]] && wlr-randr --output "$1" --mode "1920x1080@${hz}Hz" --transform "$2" >>"$LOG" 2>&1 || true
}

rotate() {
  local deg="${FOYER_ROTATE:-0}"
  if [[ -n "${WAYLAND_DISPLAY:-}" ]] && command -v wlr-randr >/dev/null; then
    # First connected output (e.g. HDMI-A-1).
    local out
    out="$(wlr-randr 2>/dev/null | awk '/^[A-Za-z]/{print $1; exit}')"
    [[ -n "$out" ]] && wlr-randr --output "$out" --transform "$deg" >>"$LOG" 2>&1 || true
    [[ -n "$out" ]] && set_mode "$out" "$deg"
  elif [[ -n "${DISPLAY:-}" ]] && command -v xrandr >/dev/null; then
    local out xdeg
    out="$(xrandr --query 2>/dev/null | awk '/ connected/{print $1; exit}')"
    case "$deg" in 90) xdeg=right ;; 270) xdeg=left ;; 180) xdeg=inverted ;; *) xdeg=normal ;; esac
    [[ -n "$out" ]] && xrandr --output "$out" --rotate "$xdeg" >>"$LOG" 2>&1 || true
    xset s off -dpms >>"$LOG" 2>&1 || true
    command -v unclutter >/dev/null && (unclutter -idle 1 -root &) || true
  fi
}

# Give the compositor a moment to bring the output up, then rotate.
sleep 3
rotate

PROFILE="$HOME/.config/foyer-chromium"
mkdir -p "$PROFILE"
# Clear the "Chromium didn't shut down correctly" state so no bubble ever shows.
sed -i 's/"exited_cleanly":false/"exited_cleanly":true/; s/"exit_type":"[^"]*"/"exit_type":"Normal"/' \
  "$PROFILE/Default/Preferences" 2>/dev/null || true

FLAGS=(
  --kiosk "$URL"
  --user-data-dir="$PROFILE"
  --noerrdialogs --disable-infobars --disable-session-crashed-bubble
  --disable-features=TranslateUI,Translate
  --autoplay-policy=no-user-gesture-required
  --check-for-update-interval=31536000
  --disk-cache-size=536870912
  --overscroll-history-navigation=0
  --disable-pinch --no-first-run --password-store=basic
)
# No --enable-features of our own: Chromium keeps only the last such switch,
# and the Raspberry Pi package passes its own (the hardware video decoder
# among them) through /etc/chromium.d before ours.
# On a Wayland session Chromium is started on the native Wayland path first:
# that is where Raspberry Pi OS gives it the hardware H.264 decoder (under
# XWayland video is decoded in software and 1080p stutters). Some older
# images exit at once on that path, so after two quick exits the loop falls
# back to XWayland for the rest of the session. FOYER_OZONE_WAYLAND=0 in
# foyer.env or local.env forces XWayland; =1 forces native Wayland.
OZONE_MODE="${FOYER_OZONE_WAYLAND:-auto}"
NATIVE_FAILS=0
ozone_flags() {
  [[ -n "${WAYLAND_DISPLAY:-}" ]] || return 0
  case "$OZONE_MODE" in
    1) echo "--ozone-platform=wayland" ;;
    0) ;;
    *) (( NATIVE_FAILS < 2 )) && echo "--ozone-platform=wayland" ;;
  esac
}

# After a power cut the Pi is often up before the Wi-Fi/router is. Once the
# player's service worker has been installed in this profile, Chromium can
# start the cached page without any network, so wait at most 20 s and go;
# before that first install (a brand-new Pi) wait until Foyer answers, or a
# browser error page would be the first thing on the wall.
wait_for_foyer() {
  local n=0
  # ?resolve=1 is answered from the live store (no database, not counted as
  # a page load).
  until curl -fsS --max-time 5 -o /dev/null "$FOYER_URL/api/display/$FOYER_DISPLAY_ID?resolve=1"; do
    n=$((n + 1)); [[ $n -eq 1 || $((n % 12)) -eq 0 ]] && echo "$(date -Is) waiting for $FOYER_URL (network?)" >>"$LOG"
    if [[ $n -ge 4 && -d "$PROFILE/Default/Service Worker/Database" ]]; then
      echo "$(date -Is) starting offline from the cached player" >>"$LOG"; return 0
    fi
    sleep 5
  done
}

# Full-screen video in mpv, above Chromium (foyer-player.py). Off unless
# FOYER_PLAYER=1 in local.env; restarting Chromium ("reload" on the
# dashboard) picks up a change. While it covers Chromium, the page must keep
# its timers, or it could not say when the video ends.
PLAYER_LOOP=""
PLAYER_FLAGS=""
video_player() {
  PLAYER_FLAGS=""
  if [[ "${FOYER_PLAYER:-0}" == "1" && -n "${WAYLAND_DISPLAY:-}" && -x /usr/local/bin/foyer-player.py ]] && command -v mpv >/dev/null; then
    if [[ -z "$PLAYER_LOOP" ]] || ! kill -0 "$PLAYER_LOOP" 2>/dev/null; then
      # The parent id lets it leave with this launcher, taking mpv with it.
      ( export FOYER_URL FOYER_PLAYER_PARENT=$$ ${FOYER_PLAYER_HWDEC:+FOYER_PLAYER_HWDEC}
        while kill -0 $$ 2>/dev/null; do /usr/local/bin/foyer-player.py; sleep 2; done ) >>/tmp/foyer-player.log 2>&1 &
      PLAYER_LOOP=$!
    fi
    PLAYER_FLAGS="--disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding"
  elif [[ -n "$PLAYER_LOOP" ]]; then
    kill "$PLAYER_LOOP" 2>/dev/null
    pkill -u "$(id -u)" -f /usr/local/bin/foyer-player.py 2>/dev/null
    PLAYER_LOOP=""
  fi
}

while true; do
  wait_for_foyer
  # local.env may have changed since the last start (the agent's frame
  # watchdog can force XWayland there; rotation lives there too).
  [[ -f /etc/foyer/local.env ]] && source /etc/foyer/local.env
  OZONE_MODE="${FOYER_OZONE_WAYLAND:-auto}"
  extra="$(ozone_flags)"
  video_player
  started=$(date +%s)
  # shellcheck disable=SC2086
  "$FOYER_CHROMIUM" "${FLAGS[@]}" $extra $PLAYER_FLAGS >>"$LOG" 2>&1
  code=$?
  ran=$(( $(date +%s) - started ))
  if [[ -n "$extra" && "$OZONE_MODE" == "auto" && $ran -lt 20 ]]; then
    NATIVE_FAILS=$((NATIVE_FAILS + 1))
    echo "$(date -Is) chromium exited ($code) after ${ran}s on native Wayland (attempt $NATIVE_FAILS of 2)" >>"$LOG"
    (( NATIVE_FAILS >= 2 )) && echo "$(date -Is) falling back to XWayland for this session" >>"$LOG"
  else
    # A run that lasted proves this path works here: only consecutive quick
    # exits count against native Wayland.
    [[ -n "$extra" ]] && NATIVE_FAILS=0
    echo "$(date -Is) chromium exited ($code) after ${ran}s, restarting in 2s" >>"$LOG"
  fi
  sleep 2
done
EOF
chmod 0755 /usr/local/bin/.foyer-kiosk.sh.new && mv -f /usr/local/bin/.foyer-kiosk.sh.new /usr/local/bin/foyer-kiosk.sh

if [[ $AGENT_ONLY -eq 0 ]]; then
say "Hooking into the session autostart"
# labwc (default compositor on current Raspberry Pi OS)
as_user mkdir -p "$KIOSK_HOME/.config/labwc"
touch "$KIOSK_HOME/.config/labwc/autostart"
grep -q foyer-kiosk "$KIOSK_HOME/.config/labwc/autostart" \
  || echo '/usr/local/bin/foyer-kiosk.sh &' >> "$KIOSK_HOME/.config/labwc/autostart"
# wayfire (Bookworm's original Wayland compositor)
as_user mkdir -p "$KIOSK_HOME/.config"
WAYFIRE_INI="$KIOSK_HOME/.config/wayfire.ini"
if [[ -f "$WAYFIRE_INI" ]] && ! grep -q foyer-kiosk "$WAYFIRE_INI"; then
  printf '\n[autostart]\nfoyer = /usr/local/bin/foyer-kiosk.sh\n' >> "$WAYFIRE_INI"
elif [[ ! -f "$WAYFIRE_INI" ]]; then
  printf '[autostart]\nfoyer = /usr/local/bin/foyer-kiosk.sh\n' > "$WAYFIRE_INI"
fi
# X11 / LXDE-pi
as_user mkdir -p "$KIOSK_HOME/.config/lxsession/LXDE-pi"
LX_AUTOSTART="$KIOSK_HOME/.config/lxsession/LXDE-pi/autostart"
touch "$LX_AUTOSTART"
grep -q foyer-kiosk "$LX_AUTOSTART" || echo '@/usr/local/bin/foyer-kiosk.sh' >> "$LX_AUTOSTART"
chown -R "$KIOSK_USER:$KIOSK_USER" "$KIOSK_HOME/.config"

if [[ "$EDITION" == "desktop" ]]; then
  say "Auto-login to desktop, no screen blanking"
  if command -v raspi-config >/dev/null; then
    raspi-config nonint do_boot_behaviour B4 >/dev/null 2>&1 || true   # desktop, auto-login
    raspi-config nonint do_blanking 1 >/dev/null 2>&1 || true          # 1 = disable blanking
    raspi-config nonint do_boot_splash 0 >/dev/null 2>&1 || true       # splash on (hides boot text)
  fi
else
  say "Console auto-login on tty1; labwc starts the kiosk"
  if command -v raspi-config >/dev/null; then
    raspi-config nonint do_boot_behaviour B2 >/dev/null 2>&1 || true   # console, auto-login
  else
    install -d /etc/systemd/system/getty@tty1.service.d
    cat > /etc/systemd/system/getty@tty1.service.d/autologin.conf <<EOF
[Service]
ExecStart=
ExecStart=-/sbin/agetty --autologin $KIOSK_USER --noclear %I \$TERM
EOF
  fi
  # When the auto-logged-in shell lands on tty1 with no compositor, exec
  # labwc. Its autostart file (written above) launches the kiosk.
  PROFILE_FILE="$KIOSK_HOME/.bash_profile"
  touch "$PROFILE_FILE"
  if ! grep -q 'foyer: start labwc' "$PROFILE_FILE"; then
    cat >> "$PROFILE_FILE" <<'EOF'

# foyer: start labwc on tty1 (kiosk). Remove this block to get a plain shell.
if [[ -z "$WAYLAND_DISPLAY" && -z "$DISPLAY" && "$(tty)" == "/dev/tty1" ]]; then
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
  exec labwc >/tmp/foyer-labwc.log 2>&1
fi
EOF
  fi
  chown "$KIOSK_USER:$KIOSK_USER" "$PROFILE_FILE"
  # No console blanking either.
  if [[ -f /boot/firmware/cmdline.txt ]] && ! grep -q consoleblank= /boot/firmware/cmdline.txt; then
    sed -i '1 s/$/ consoleblank=0/' /boot/firmware/cmdline.txt
  fi
  # Minimal labwc config: no window decorations, no gaps, fixed position.
  as_user mkdir -p "$KIOSK_HOME/.config/labwc"
  if [[ ! -f "$KIOSK_HOME/.config/labwc/rc.xml" ]]; then
    cat > "$KIOSK_HOME/.config/labwc/rc.xml" <<'EOF'
<?xml version="1.0"?>
<labwc_config>
  <core><decoration>none</decoration><gap>0</gap></core>
  <theme><cornerRadius>0</cornerRadius></theme>
  <windowRules>
    <windowRule identifier="*" serverDecoration="no" fixedPosition="yes" />
  </windowRules>
</labwc_config>
EOF
    chown "$KIOSK_USER:$KIOSK_USER" "$KIOSK_HOME/.config/labwc/rc.xml"
  fi
fi

# Weekly reboot, Monday 4 AM local — keeps memory fresh on a 24/7 box.
cat > /etc/cron.d/foyer-weekly-reboot <<'EOF'
0 4 * * 1 root /sbin/shutdown -r now "Foyer weekly reboot"
EOF
chmod 0644 /etc/cron.d/foyer-weekly-reboot
fi # AGENT_ONLY

# ── 4. Agent ─────────────────────────────────────────────────────────────────
say "Installing the Foyer agent"
install -d -m 0750 /var/lib/foyer
if [[ $AGENT_ONLY -eq 1 && -x /usr/local/bin/foyer-agent.sh ]]; then
  : # the agent's verified update already put the new script in place
else
  if ! curl -fsSL "$FOYER_URL/pi/foyer-agent.sh" -o /usr/local/bin/foyer-agent.sh.new; then
    echo "Could not download $FOYER_URL/pi/foyer-agent.sh" >&2; exit 1
  fi
  chmod 0755 /usr/local/bin/foyer-agent.sh.new && mv -f /usr/local/bin/foyer-agent.sh.new /usr/local/bin/foyer-agent.sh
fi

# Local media server: the page plays the store from 127.0.0.1:8787 (as
# nobody; the store is world-readable, its parent traversable).
install -d -m 0755 /var/lib/foyer/media
chmod 0751 /var/lib/foyer
# Chromium treats a public HTTPS page reaching 127.0.0.1 as a local-network
# request and, in newer builds, asks permission a kiosk cannot grant. Allow
# it for Foyer's origin by policy (both the older and the newer policy names;
# unknown names are ignored).
foyer_origin="$(echo "$FOYER_URL" | sed -E 's#^(https?://[^/]+).*#\1#')"
for pdir in /etc/chromium/policies/managed /etc/chromium-browser/policies/managed; do
  install -d -m 0755 "$pdir"
  cat > "$pdir/foyer.json" <<EOF
{
  "InsecurePrivateNetworkRequestsAllowedForUrls": ["$foyer_origin"],
  "LocalNetworkAccessAllowedForUrls": ["$foyer_origin"]
}
EOF
  chmod 0644 "$pdir/foyer.json"
done
if [[ ! -x /usr/local/bin/foyer-media-server.py ]]; then
  if curl -fsSL "$FOYER_URL/pi/foyer-media-server.py" -o /usr/local/bin/.foyer-media-server.py.new; then
    chmod 0755 /usr/local/bin/.foyer-media-server.py.new && mv -f /usr/local/bin/.foyer-media-server.py.new /usr/local/bin/foyer-media-server.py
  else
    echo "Could not download the media server; the screen streams from the CDN until the next update." >&2
  fi
fi
cat > /etc/systemd/system/foyer-media.service <<'EOF'
[Unit]
Description=Foyer local media server (127.0.0.1:8787, read-only)
After=network.target

[Service]
User=nobody
Group=nogroup
ExecStart=/usr/bin/python3 /usr/local/bin/foyer-media-server.py
Restart=always
RestartSec=2
Nice=5
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes

[Install]
WantedBy=multi-user.target
EOF
if [[ -x /usr/local/bin/foyer-media-server.py ]]; then
  systemctl daemon-reload
  systemctl enable --now foyer-media.service >/dev/null 2>&1 || true
  systemctl restart foyer-media.service >/dev/null 2>&1 || true
fi

# Optional video player (off until FOYER_PLAYER=1; the kiosk launcher runs
# it). An update brings it from the signed release, never from here.
if [[ $AGENT_ONLY -eq 0 ]]; then
  if curl -fsSL "$FOYER_URL/pi/foyer-player.py" -o /usr/local/bin/.foyer-player.py.new; then
    chmod 0755 /usr/local/bin/.foyer-player.py.new && mv -f /usr/local/bin/.foyer-player.py.new /usr/local/bin/foyer-player.py
  fi
fi

# Optional HDMI-CEC (off until enabled on the dashboard): its own timer,
# never in the kiosk or agent path.
if [[ ! -x /usr/local/bin/foyer-cec.sh ]]; then
  if curl -fsSL "$FOYER_URL/pi/foyer-cec.sh" -o /usr/local/bin/.foyer-cec.sh.new; then
    chmod 0755 /usr/local/bin/.foyer-cec.sh.new && mv -f /usr/local/bin/.foyer-cec.sh.new /usr/local/bin/foyer-cec.sh
  fi
fi
cat > /etc/systemd/system/foyer-cec.service <<'EOF'
[Unit]
Description=Foyer HDMI-CEC (TV on/off by schedule, optional)

[Service]
Type=oneshot
ExecStart=/usr/local/bin/foyer-cec.sh
EOF
cat > /etc/systemd/system/foyer-cec.timer <<'EOF'
[Unit]
Description=Run the Foyer CEC check every minute

[Timer]
OnBootSec=90s
OnCalendar=*-*-* *:*:00
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
[[ -x /usr/local/bin/foyer-cec.sh ]] && systemctl enable --now foyer-cec.timer >/dev/null 2>&1 || true

cat > /etc/systemd/system/foyer-agent.service <<'EOF'
[Unit]
Description=Foyer signage agent (check-in + remote commands)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=/etc/foyer/foyer.env
ExecStart=/usr/local/bin/foyer-agent.sh
EOF

cat > /etc/systemd/system/foyer-agent.timer <<'EOF'
[Unit]
Description=Run the Foyer agent every minute

[Timer]
OnBootSec=45s
OnUnitActiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now foyer-agent.timer >/dev/null

if [[ $AGENT_ONLY -eq 0 ]]; then
  say "Checking in for the first time"
  if /usr/local/bin/foyer-agent.sh; then
    echo "The display should now show as a Raspberry Pi in the Foyer admin."
  else
    echo "First check-in failed — check the URL and display id in /etc/foyer/foyer.env." >&2
  fi
fi

# ── 5. Tailscale (optional) ──────────────────────────────────────────────────
if [[ $TAILSCALE -eq 1 ]]; then
  say "Joining Tailscale"
  if ! command -v tailscale >/dev/null; then
    curl -fsSL https://tailscale.com/install.sh | sh >/dev/null 2>&1 || { echo "Tailscale install failed; skipping." >&2; TAILSCALE=0; }
  fi
  if [[ $TAILSCALE -eq 1 ]]; then
    TS_KEY=""
    if [[ -n "$TAILSCALE_KEY_FILE" ]]; then
      TS_KEY="$(tr -d '[:space:]' < "$TAILSCALE_KEY_FILE")"
    elif [[ -r /dev/tty ]]; then
      printf 'Tailscale auth key (single-use, tagged tag:foyer-signage; input hidden): ' > /dev/tty
      IFS= read -rs TS_KEY < /dev/tty; echo > /dev/tty
    fi
    if [[ -n "$TS_KEY" ]]; then
      # The key goes to tailscale through a root-only file, never on its
      # command line. --ssh lets you reach the Pi through Tailscale SSH
      # under your ACLs; no DNS override.
      TS_FILE="$(mktemp -p /dev/shm foyer-ts.XXXXXX 2>/dev/null || mktemp)"; chmod 0600 "$TS_FILE"; printf '%s' "$TS_KEY" > "$TS_FILE"; unset TS_KEY
      if tailscale up --auth-key="file:$TS_FILE" --advertise-tags=tag:foyer-signage --ssh --accept-dns=false >/dev/null 2>&1; then
        echo "Tailscale: $(tailscale ip -4 2>/dev/null | head -1)"
      else
        echo "tailscale up failed (is the key single-use and allowed for tag:foyer-signage?)." >&2
      fi
      rm -f "$TS_FILE"
    else
      echo "No Tailscale key given; skipping." >&2
    fi
  fi
fi

say "Done"
echo "Kiosk URL: $FOYER_URL/display/$DISPLAY_ID"
echo "Rotation:  $(grep "^FOYER_ROTATE=" "$ETC/local.env" 2>/dev/null | cut -d= -f2)°   User: $KIOSK_USER   Edition: $EDITION"
echo "Logs:      /tmp/foyer-kiosk.log (kiosk), journalctl -u foyer-agent (agent)"
if [[ $DO_REBOOT -eq 1 ]]; then
  echo "Rebooting…"; sleep 2; systemctl reboot
else
  echo "Reboot the Pi to start the kiosk:  sudo reboot"
fi
