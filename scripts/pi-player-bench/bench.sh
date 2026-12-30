#!/usr/bin/env bash
#
# Foyer player test for ONE spare Raspberry Pi 4 (Burke Hall). Not part of the
# Foyer release: nothing here is installed, and no other screen uses it.
#
# The same content is shown four ways:
#   A1 Foyer in Chromium, at the TV's own choice of mode (4K at 30 Hz on some)
#   A2 Foyer in Chromium, at 1080p 60 Hz. If this is smooth, a player of our
#      own may not be needed for slides.
#   B  a native player inside the Pi's desktop at 1080p 60 Hz, text on top
#   C  a native player straight on the display chip at 1080p 60 Hz: video on
#      one hardware layer, text on another, both already turned
# A is judged by eye; B and C also count late and dropped frames.
#
#   sudo bash bench.sh [--scroll FILE.mp4] [--seconds 60]
#
# While it runs the TV leaves Foyer for several minutes. Nothing about the
# TV mode is saved. At the end, or if it is
# interrupted, it restarts the desktop, which starts Foyer again.
set -uo pipefail

REF="${FOYER_BENCH_REF:-main}"
RAW="https://raw.githubusercontent.com/matthewboylenow/foyer/$REF"
SECONDS_EACH=60
SCROLL=""
TEST_PI=0
WORK="${FOYER_BENCH_DIR:-/var/tmp/foyer-player-test}"
HERE="$(cd "$(dirname "$0")" && pwd)"

die() { echo "Stopped: $*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }
# Questions go to the terminal, so the script still works when piped.
ask() { local a=""; read -r -p "$1 " a < /dev/tty || true; echo "$a"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --scroll) SCROLL="${2:-}"; [[ -f "$SCROLL" ]] || die "no such file: $SCROLL"; shift 2 ;;
    --seconds) SECONDS_EACH="${2:-}"; [[ "$SECONDS_EACH" =~ ^[0-9]+$ ]] || die "--seconds needs a number"; shift 2 ;;
    --this-is-a-spare-pi) TEST_PI=1; shift ;;
    *) die "unknown option $1" ;;
  esac
done

# ── Only ever on the spare Pi ────────────────────────────────────────────────
host="$(hostname)"
case "$host" in
  *church*|*meaney*) die "$host is a screen in use. This test is only for the Burke Hall Pi." ;;
esac
if systemctl cat foyer-christmas.service >/dev/null 2>&1; then
  die "this Pi has the Christmas Memorial Scroll on it. Nothing was changed."
fi
if [[ "$host" != "foyer-burke-hall" && $TEST_PI -ne 1 ]]; then
  die "this Pi is called '$host', not foyer-burke-hall. If it really is the spare one, add --this-is-a-spare-pi"
fi
[[ $EUID -eq 0 ]] || die "run it with sudo"
grep -q 'Raspberry Pi 4' /proc/device-tree/model 2>/dev/null || die "this is not a Raspberry Pi 4"

FOYER_USER="$(. /etc/foyer/foyer.env 2>/dev/null; echo "${FOYER_USER:-${SUDO_USER:-pi}}")"
uid="$(id -u "$FOYER_USER" 2>/dev/null)" || die "no user $FOYER_USER"
RUN_DIR="/run/user/$uid"
rotate="$(. /etc/foyer/foyer.env 2>/dev/null; . /etc/foyer/local.env 2>/dev/null; echo "${FOYER_ROTATE:-270}")"

# ── Tools and files ──────────────────────────────────────────────────────────
need=()
for t in mpv ffmpeg jq curl; do command -v "$t" >/dev/null || need+=("$t"); done
if [[ ${#need[@]} -gt 0 ]]; then
  [[ "$(ask "This installs ${need[*]} on this Pi. Continue? [y/N]")" =~ ^[Yy] ]] || die "nothing was changed"
  apt-get update -qq && apt-get install -y -qq "${need[@]}" || die "installing ${need[*]} failed"
fi
mkdir -p "$WORK" && chmod 0755 "$WORK" || die "cannot write to $WORK"
[[ "$(df -Pk "$WORK" | awk 'NR==2{print $4}')" -gt 1500000 ]] || die "less than 1.5 GB free"

fetch() { # fetch REPO_PATH NAME
  [[ -s "$WORK/$2" ]] && return 0
  if [[ -s "$HERE/$2" ]]; then cp "$HERE/$2" "$WORK/$2"; return; fi
  curl -fsSL --max-time 300 "$RAW/$1" -o "$WORK/$2.part" && mv "$WORK/$2.part" "$WORK/$2" || die "could not download $1"
}
say "Getting the test files"
rm -f "$WORK/probe.lua" "$WORK/welcome-text.png"
fetch scripts/pi-player-bench/probe.lua probe.lua
fetch scripts/pi-player-bench/welcome-text.png welcome-text.png
fetch public/media/hero-2026-portrait.mp4 welcome.mp4

FF=(ffmpeg -nostdin -v error -y)
ENC=(-an -c:v libx264 -preset veryfast -crf 18 -profile:v high -pix_fmt yuv420p -movflags +faststart)

clips=(welcome welcome30)
# The welcome video is 24 frames a second, which a 60 Hz TV cannot show evenly
# (frames last 2 and 3 refreshes in turn). This copy runs at an even 30.
[[ -s "$WORK/welcome30.mp4" ]] || { "${FF[@]}" -i "$WORK/welcome.mp4" -vf "setpts=PTS*24/30" -r 30 "${ENC[@]}" "$WORK/welcome30.part.mp4" && mv "$WORK/welcome30.part.mp4" "$WORK/welcome30.mp4"; } || die "preparing the 30 fps copy failed"
if [[ -n "$SCROLL" ]]; then
  # 25 seconds is enough to cross the loop point twice in a minute.
  rm -f "$WORK/scroll.mp4" "$WORK"/scroll-turned-*.mp4
  "${FF[@]}" -ss 30 -i "$SCROLL" -t 25 "${ENC[@]}" "$WORK/scroll.mp4" || die "reading $SCROLL failed"
  clips+=(scroll)
fi

raw_text() { # raw_text OUT [FILTER]   premultiplied BGRA, what mpv overlays take
  "${FF[@]}" -i "$WORK/welcome-text.png" -vf "format=gbrap,premultiply=inplace=1${2:+,$2},format=bgra" -f rawvideo "$1"
}
raw_text "$WORK/text.bgra" || die "preparing the text picture failed"

# ── Leave Foyer, and always come back ────────────────────────────────────────
if systemctl is-active --quiet display-manager.service; then SESSION=display-manager.service; else SESSION=getty@tty1.service; fi
restored=0
restore() {
  [[ $restored -eq 1 ]] && return; restored=1
  pkill -f "$WORK/probe.lua" 2>/dev/null
  say "Putting Foyer back"
  systemctl restart "$SESSION"
}
trap restore EXIT
trap 'exit 130' INT TERM

mode="$(cat /sys/class/drm/card*-HDMI-A-*/modes 2>/dev/null | head -1)"
echo "TV: ${mode:-unknown}   Foyer rotation: $rotate"
[[ "$(ask "The TV will leave Foyer for several minutes. Start? [y/N]")" =~ ^[Yy] ]] || { restored=1; die "nothing was changed on the screen"; }

RESULTS="$WORK/results.txt"
{ echo "Foyer player test, $(date -Is), $host"; . /etc/os-release; echo "$PRETTY_NAME, $(uname -r), $(mpv --version | head -1)"; echo "TV mode: ${mode:-unknown}, rotation $rotate"; } > "$RESULTS"

cpu_ticks() { awk '/^cpu /{print $2+$3+$4+$6+$7+$8, $2+$3+$4+$5+$6+$7+$8+$9}' /proc/stat; }

# Older mpv versions lack this profile and exit when it is named.
FAST=(); mpv --no-config --profile=help 2>/dev/null | grep -qE "^\s+fast\b" && FAST=(--profile=fast)

# play LABEL CLIP_FILE TEXT_FILE W H -- command prefix and mpv options
play() {
  local label="$1" clip="$2" text="$3" w="$4" h="$5"; shift 6
  local out="$WORK/out.json" log="$WORK/log-${label// /-}.txt"; rm -f "$out"; touch "$out"; chmod 0666 "$out"
  local b0 t0 b1 t1; read -r b0 t0 < <(cpu_ticks)
  timeout $((SECONDS_EACH + 60)) "$@" --no-config --fullscreen --loop-file=inf --no-audio --no-osc --osd-level=0 --cursor-autohide=always \
    "${FAST[@]}" --video-sync=display-resample --script="$WORK/probe.lua" \
    --script-opts="probe-overlay=$text,probe-w=$w,probe-h=$h,probe-seconds=$SECONDS_EACH,probe-out=$out" \
    --msg-level=all=v "$clip" > "$log" 2>&1 < /dev/null
  read -r b1 t1 < <(cpu_ticks)
  if [[ ! -s "$out" ]]; then
    echo "$label: did not play" | tee -a "$RESULTS"
    grep -iE 'error|fail' "$log" | head -5 | sed 's/^/    /' | tee -a "$RESULTS"
    return 1
  fi
  local cpu=$(( (b1 - b0) * 100 / (t1 - t0 > 0 ? t1 - t0 : 1) ))
  jq -r --arg l "$label" --arg c "$cpu" --arg t "$(vcgencmd measure_temp 2>/dev/null | tr -dc '0-9.')" --arg th "$(vcgencmd get_throttled 2>/dev/null | cut -d= -f2)" \
    '"\($l): decoder \(.hwdec) \(.interop) | dropped \(.frame_drop_count + .decoder_frame_drop_count), late \(.vo_delayed_frame_count), mistimed \(.mistimed_frame_count) in \(.seconds)s at \(.video_fps) fps | TV \(.output) \(.display_fps) Hz | loops \(.loops) | text \(.text_shown) | cpu \($c)% | \($t)C throttled \($th)"' "$out" | tee -a "$RESULTS"
}
rate() { echo "    looked: $(ask "How did that look? (smooth / slight hitches / choppy, plus anything odd)")" >> "$RESULTS"; }

# ── A: Chromium ──────────────────────────────────────────────────────────────
sock="$(find "$RUN_DIR" -maxdepth 1 -name 'wayland-[0-9]*' ! -name '*.lock' -printf '%f\n' 2>/dev/null | head -1)"
desk() { runuser -u "$FOYER_USER" -- env XDG_RUNTIME_DIR="$RUN_DIR" WAYLAND_DISPLAY="$sock" "$@"; }
tv_out() { desk wlr-randr 2>/dev/null | awk '/^[A-Za-z]/{print $1; exit}'; }
tv_mode() { desk wlr-randr 2>/dev/null | awk '/current/{printf "%s@%dHz", $1, $3 + 0.5; exit}'; }
CHROMIUM="$(. /etc/foyer/foyer.env 2>/dev/null; echo "${FOYER_CHROMIUM:-}")"
[[ -x "$CHROMIUM" ]] || CHROMIUM="$(command -v chromium || command -v chromium-browser)"
FOYER_RUNS=0; pgrep -f /usr/local/bin/foyer-kiosk.sh >/dev/null && FOYER_RUNS=1

stop_foyer() { pkill -f /usr/local/bin/foyer-kiosk.sh 2>/dev/null; pkill -f -- '--kiosk' 2>/dev/null; sleep 2; }
judge_foyer() { # judge_foyer LABEL   Foyer itself must still be running
  echo "$1 welcome: Foyer in Chromium, TV $(tv_mode)" | tee -a "$RESULTS"
  echo "Wait for the Welcome slide with the moving background and watch it through."
  rate
}
judge_scroll() { # judge_scroll LABEL   the clip alone, in a page of its own
  [[ -n "$SCROLL" && -x "$CHROMIUM" ]] || return 0
  echo '<!doctype html><body style="margin:0;background:#000;overflow:hidden"><video src="scroll.mp4" autoplay muted loop style="display:block;width:100vw;height:100vh;object-fit:contain">' > "$WORK/scroll.html"
  echo "$1 scroll: Chromium, TV $(tv_mode)" | tee -a "$RESULTS"
  desk timeout "$SECONDS_EACH" "$CHROMIUM" --kiosk "file://$WORK/scroll.html" --user-data-dir="/tmp/foyer-player-test-chromium" --ozone-platform=wayland \
    --autoplay-policy=no-user-gesture-required --no-first-run --noerrdialogs --password-store=basic > "$WORK/log-$1-scroll.txt" 2>&1 < /dev/null
  rate
}

at_1080=0
if [[ -z "$sock" ]]; then
  echo "A: no Wayland desktop is running, skipped" | tee -a "$RESULTS"
else
  say "A: Chromium"
  out="$(tv_out)"
  # Foyer's launcher may have chosen 1080p already: A1 is the TV's own choice.
  pref="$(desk wlr-randr | awk '/preferred/{print $1 "@" $3 "Hz"; exit}')"
  if [[ -n "$pref" ]] && ! desk wlr-randr | grep -q 'preferred, current'; then
    desk wlr-randr --output "$out" --mode "$pref" --transform "$rotate" && sleep 4
  fi
  native="$(tv_mode)"
  if [[ $FOYER_RUNS -eq 1 ]]; then judge_foyer A1; else echo "A: Foyer is not running on this Pi, its slide was not judged" | tee -a "$RESULTS"; fi
  # Same mode, still under Foyer, so only the resolution differs.
  if [[ "$native" == "1920x1080@60Hz" ]]; then
    echo "A2: this TV already runs at 1080p 60 Hz, same as A1" | tee -a "$RESULTS"; at_1080=1
  else
    # Exactly the refresh rate the TV lists (60 or 59.94), or wlr-randr refuses.
    hz="$(desk wlr-randr | awk '$1=="1920x1080" && $3>=59 && $3<=60.5 && $3>best {best=$3} END{print best}')"
    if [[ -n "$hz" ]] && desk wlr-randr --output "$out" --mode "1920x1080@${hz}Hz" --transform "$rotate"; then
      sleep 4; at_1080=1
      [[ $FOYER_RUNS -eq 1 ]] && judge_foyer A2
    else
      echo "A2: could not switch this TV to 1080p 60 Hz" | tee -a "$RESULTS"
    fi
  fi
  stop_foyer
  [[ $at_1080 -eq 1 ]] && judge_scroll A2
fi

# ── B: inside the desktop ────────────────────────────────────────────────────
say "B: native player inside the desktop"
if [[ -n "$sock" ]]; then
  for c in "${clips[@]}"; do
    text="$WORK/text.bgra"; [[ "$c" == scroll ]] && text=""
    play "B $c" "$WORK/$c.mp4" "$text" 1080 1920 -- runuser -u "$FOYER_USER" -- env XDG_RUNTIME_DIR="$RUN_DIR" WAYLAND_DISPLAY="$sock" \
      mpv --vo=gpu --gpu-context=wayland --hwdec=v4l2m2m,drm,v4l2m2m-copy,drm-copy && rate
  done
else
  echo "B: no Wayland desktop is running, skipped" | tee -a "$RESULTS"
fi

# ── C: straight on the display chip ──────────────────────────────────────────
say "C: native player on the display chip's own layers"
systemctl stop "$SESSION"; sleep 3
DRM=(mpv --vo=gpu --gpu-context=drm --drm-mode=1920x1080@60 --drm-draw-plane=overlay --drm-drmprime-video-plane=primary)
# Foyer's 270 is a quarter turn anticlockwise, 90 clockwise; checked by eye below.
turn=2; [[ "$rotate" == 90 ]] && turn=1
while :; do
  raw_text "$WORK/text-turned.bgra" "transpose=$turn"
  timeout 20 "${DRM[@]}" --no-config --no-audio --osd-level=0 --script="$WORK/probe.lua" \
    --script-opts="probe-overlay=$WORK/text-turned.bgra,probe-w=1920,probe-h=1080,probe-seconds=5,probe-warmup=1,probe-out=$WORK/turn.json" \
    'av://lavfi:color=c=0x1F346D:s=1920x1080:r=30' > "$WORK/log-turn.txt" 2>&1 < /dev/null
  a="$(ask "The Welcome slide was on the TV for a few seconds. Upright, upside down, or nothing? [u/d/n] (r shows it again)")"
  case "$a" in
    [Uu]*) break ;;
    [Dd]*) turn=$((3 - turn)) ;;
    [Nn]*) echo "C: nothing appeared in the orientation check" | tee -a "$RESULTS"; grep -iE 'error|fail' "$WORK/log-turn.txt" | head -5 | tee -a "$RESULTS"; turn=0; break ;;
  esac
done
if [[ $turn -ne 0 ]]; then
  for c in "${clips[@]}"; do
    f="$WORK/$c-turned-$turn.mp4"
    [[ -s "$f" ]] || { echo "Turning $c (a few minutes at most)"; "${FF[@]}" -i "$WORK/$c.mp4" -vf "transpose=$turn" "${ENC[@]}" "$f.part.mp4" && mv "$f.part.mp4" "$f"; } || { echo "C $c: turning the video failed" | tee -a "$RESULTS"; continue; }
    text="$WORK/text-turned.bgra"; [[ "$c" == scroll ]] && text=""
    # No copying fallback: if the video cannot go on its own layer, say so.
    play "C $c" "$f" "$text" 1920 1080 -- "${DRM[@]}" --gpu-hwdec-interop=drmprime-overlay --hwdec=v4l2m2m,drm && rate
  done
fi

# ── Back to Foyer ────────────────────────────────────────────────────────────
restore
say "Results (also in $RESULTS). Paste everything below this line into the thread."
cat "$RESULTS"
