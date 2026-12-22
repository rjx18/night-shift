#!/usr/bin/env bash
. "$(dirname "$0")/common.sh"
load_project "$@"
ok=0
bad() { say "$*"; ok=1; }
if find_codor; then say "Codor is installed."; else bad "Codor is missing, so the hourly check cannot post."; fi
timer="night-shift-hourly-$NAME"
if has_systemd; then
  if systemctl --user is-active --quiet "$timer.timer"; then say "The hourly director check is on."
  else bad "The hourly timer is not running."; fi
elif running hourly; then say "systemd is off; the hourly check is running from the start script."
else bad "systemd is off and the hourly check is not running: run .night-shift/start.sh."; fi
if [ -x "$PROJECT/.night-shift/watch" ]; then
  if out=$("$PROJECT/.night-shift/watch" --once 2>&1); then say "The machine watch works and finds nothing wrong now."
  else bad "The machine watch reports: $(printf '%s' "$out" | head -n 1)"; fi
else bad "The machine watch is not installed."; fi
if NIGHT_SHIFT_GPU_WAIT=1 "$PROJECT/.night-shift/gpu-turn" true >/dev/null 2>&1; then say "The graphics card lock works and is free."
else bad "The graphics card lock is missing or held by another run."; fi
command -v nvidia-smi >/dev/null || say "No NVIDIA card was found, so the watch skips graphics memory."
exit $ok
