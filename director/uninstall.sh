#!/usr/bin/env bash
. "$(dirname "$0")/common.sh"
load_project "$@"
timer="night-shift-hourly-$NAME"
if [ -f "$UNITS/$timer.timer" ]; then
  if has_systemd; then systemctl --user disable --now "$timer.timer" >/dev/null 2>&1 || true; fi
  rm -f "$UNITS/$timer.timer" "$UNITS/$timer.service"
  if has_systemd; then systemctl --user daemon-reload; fi
fi
stop_service hourly
rm -f "$SHARE/director/hourly.sh" "$SHARE/director/hourly-loop.sh" "$SHARE/director/watch.py" "$SHARE/director/gpu-turn"
rmdir "$SHARE/director" 2>/dev/null || true
rm -f "$PROJECT/.night-shift/watch" "$PROJECT/.night-shift/gpu-turn"
tidy
say "Removed the hourly check, the machine watch and the graphics card lock."
