#!/usr/bin/env bash
# The Telegram bridge. Safe to run twice.
. "$(dirname "$0")/../director/common.sh"
load_project "$@"
ignore_settings
find_codor || fail "Codor is missing, and the Telegram bridge needs it. Install Codor, then run this again."
/usr/bin/python3 -I -c 'import requests' 2>/dev/null ||
  fail "Python's requests library is missing: run 'sudo apt install python3-requests', then run this again."
mkdir -p "$PRIVATE" "$STATE/telegram" "$PROJECT/artifacts"
chmod 700 "$HOME/.config/night-shift" "$PRIVATE" "$STATE" "$STATE/telegram"
fresh=0
if put "$SHARE/telegram/bridge.py" 700 <"$REPO/telegram/bridge.py"; then fresh=1; fi
put "$PROJECT/.night-shift/telegram" 700 <<W || true
#!/usr/bin/env bash
exec /usr/bin/python3 -IB $(printf '%q' "$SHARE/telegram/bridge.py") --project $(printf '%q' "$PROJECT") "\$@"
W
if [ ! -f "$PRIVATE/telegram.json" ] && [ -t 0 ]; then bash "$REPO/telegram/set-token.sh" "$PROJECT"; fi
unit="night-shift-telegram-$NAME.service"
if has_systemd; then
  changed=0
  if put "$UNITS/$unit" 600 <<U; then changed=1; fi
[Unit]
Description=Night Shift Telegram bridge ($NAME)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$PROJECT
ExecStart=/usr/bin/python3 -IBu "$SHARE/telegram/bridge.py" --project "$PROJECT" listen
Restart=on-failure
RestartSec=12
RestartPreventExitStatus=78
UMask=0077
LimitCORE=0
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths="$PRIVATE" "$STATE/telegram"
TimeoutStopSec=10

[Install]
WantedBy=default.target
U
  if [ "$changed" = 1 ]; then systemctl --user daemon-reload; fi
  if [ -f "$PRIVATE/telegram.json" ]; then
    systemctl --user enable --now "$unit" >/dev/null 2>&1 || fail "The bridge service was written but systemd would not start it."
    if [ "$changed$fresh" != 00 ]; then systemctl --user restart "$unit"; fi
    say "The Telegram bridge is running, and it comes back after a restart."
  else
    say "The Telegram bridge is installed but not started: it has no bot token yet."
  fi
else
  start_script telegram /usr/bin/python3 -IBu "$SHARE/telegram/bridge.py" --project "$PROJECT" listen
  if [ -f "$PRIVATE/telegram.json" ]; then
    if [ "$fresh" = 1 ] && running telegram; then kill "$(cat "$STATE/telegram.pid")" && sleep 1; fi
    bash "$SHARE/start.d/telegram.sh" >/dev/null
    say "systemd is off here, so the bridge runs from .night-shift/start.sh; run that again after each restart."
  else
    say "The Telegram bridge is installed but not started: it has no bot token yet."
  fi
fi
if [ ! -f "$PRIVATE/telegram.json" ]; then
  say "Type the token yourself, in your own terminal: bash $REPO/telegram/set-token.sh $(printf '%q' "$PROJECT")"
elif [ ! -f "$PRIVATE/chat" ]; then
  say "Next, link your Telegram chat: bash $REPO/telegram/pair.sh $(printf '%q' "$PROJECT")"
fi
say "Only one computer may listen to a bot: give each computer its own bot."
