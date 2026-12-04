#!/usr/bin/env bash
# Foyer HDMI-CEC timer (optional, per device). Run every minute by
# foyer-cec.timer, entirely outside the kiosk and agent paths: a TV that
# ignores CEC can never delay or disturb playback. Reads the device's
# local settings (written by the agent from the dashboard):
#   FOYER_CEC_ENABLED=1  FOYER_CEC_ON=06:00  FOYER_CEC_OFF=23:00
# At the "on" minute it wakes the TV, at the "off" minute it puts it in
# standby, each with a ten-second timeout, and records the result in
# /var/lib/foyer/cec.state for the agent to report.
set -u
ETC="${FOYER_ETC:-/etc/foyer}"
VAR="${FOYER_VAR:-/var/lib/foyer}"
# shellcheck disable=SC1091
[[ -f "$ETC/local.env" ]] && source "$ETC/local.env"
[[ "${FOYER_CEC_ENABLED:-0}" == "1" ]] || exit 0
now="$(date +%H:%M)"
action=""
[[ "$now" == "${FOYER_CEC_ON:-}" ]] && action="on"
[[ "$now" == "${FOYER_CEC_OFF:-}" ]] && action="standby"
[[ -z "$action" ]] && exit 0
# Pis installed before 2.3 were updated without apt, so cec-client may be
# missing: report that as a failed switch (the card shows why).
ok=false; err=""
if ! command -v cec-client >/dev/null; then
  err="cec-client missing: sudo apt install cec-utils"
elif echo "$action 0" | timeout 10 cec-client -s -d 1 >/dev/null 2>&1; then
  ok=true
else
  err="cec-client failed or timed out (no CEC adapter, or the TV ignores CEC)"
fi
jq -cn --arg a "$action" --arg at "$(date -Is)" --argjson ok "$ok" --arg err "$err" \
  '{cecLastAction: $a, cecLastAt: $at, cecLastOk: $ok} + (if $err == "" then {} else {cecError: $err} end)' \
  > "$VAR/cec.state.tmp" 2>/dev/null && mv -f "$VAR/cec.state.tmp" "$VAR/cec.state"
exit 0
