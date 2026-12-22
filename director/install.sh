#!/usr/bin/env bash
# The hourly director check, the machine watch and the graphics card lock. Safe to run twice.
. "$(dirname "$0")/common.sh"
load_project "$@"
ignore_settings
find_codor || fail "Codor is missing, and the hourly check needs it. Install Codor, then run this again."
for f in hourly.sh hourly-loop.sh watch.py gpu-turn; do put "$SHARE/director/$f" 700 <"$REPO/director/$f" || true; done
put "$PROJECT/.night-shift/gpu-turn" 700 <<W || true
#!/usr/bin/env bash
exec $(printf '%q' "$SHARE/director/gpu-turn") "\$@"
W
put "$PROJECT/.night-shift/watch" 700 <<W || true
#!/usr/bin/env bash
exec python3 -I $(printf '%q' "$SHARE/director/watch.py") --queue $(printf '%q' "$STATE/telegram/queue.sqlite") "\$@"
W
say "Installed the machine watch and the graphics card lock in .night-shift/."
timer="night-shift-hourly-$NAME"
if has_systemd; then
  changed=0
  if put "$UNITS/$timer.service" 600 <<U; then changed=1; fi
[Unit]
Description=Night Shift hourly director check ($NAME)

[Service]
Type=oneshot
TimeoutStartSec=45s
WorkingDirectory=$PROJECT
Environment="PATH=$(service_path)"
ExecStart=/usr/bin/env bash "$SHARE/director/hourly.sh" "$CODOR" $CHANNEL $DIRECTOR
U
  if put "$UNITS/$timer.timer" 600 <<U; then changed=1; fi
[Unit]
Description=Night Shift hourly director check ($NAME)

[Timer]
OnCalendar=hourly
Persistent=true

[Install]
WantedBy=timers.target
U
  if [ "$changed" = 1 ]; then systemctl --user daemon-reload; fi
  systemctl --user enable --now "$timer.timer" >/dev/null 2>&1 || fail "The hourly timer was written but systemd would not start it."
  say "The hourly director check is on, and it comes back after a restart."
else
  start_script hourly bash "$SHARE/director/hourly-loop.sh" "$CODOR" "$CHANNEL" "$DIRECTOR"
  bash "$SHARE/start.d/hourly.sh" >/dev/null
  say "systemd is off here, so the hourly check runs from .night-shift/start.sh; run that again after each restart."
fi
