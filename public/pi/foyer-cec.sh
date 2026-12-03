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
command -v cec-client >/dev/null || { echo '{"error":"cec-client missing"}' > "$VAR/cec.state"; exit 0; }
ok=false
if echo "$action 0" | timeout 10 cec-client -s -d 1 >/dev/null 2>&1; then ok=true; fi
printf '{"cecLastAction":"%s","cecLastAt":"%s","cecLastOk":%s}\n' "$action" "$(date -Is)" "$ok" > "$VAR/cec.state.tmp" && mv -f "$VAR/cec.state.tmp" "$VAR/cec.state"
exit 0
