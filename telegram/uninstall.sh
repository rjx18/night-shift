#!/usr/bin/env bash
. "$(dirname "$0")/../director/common.sh"
load_project "$@"
unit="night-shift-telegram-$NAME.service"
if [ -f "$UNITS/$unit" ]; then
  if has_systemd; then systemctl --user disable --now "$unit" >/dev/null 2>&1 || true; fi
  rm -f "$UNITS/$unit"
  if has_systemd; then
    systemctl --user daemon-reload
    systemctl --user reset-failed "$unit" >/dev/null 2>&1 || true
  fi
fi
stop_service telegram
rm -f "$SHARE/telegram/bridge.py" "$PROJECT/.night-shift/telegram" "$PRIVATE/telegram.json" "$PRIVATE/chat" "$PRIVATE/pair"
rmdir "$SHARE/telegram" "$PRIVATE" "$HOME/.config/night-shift" 2>/dev/null || true
[ ! -d "$STATE/telegram" ] || rm -rf -- "$STATE/telegram"
tidy
say "Removed the Telegram bridge, its saved token, chat link and message queue."
