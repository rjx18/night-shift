#!/usr/bin/env bash
. "$(dirname "$0")/../director/common.sh"
load_project "$@"
ok=0
bad() { say "$*"; ok=1; }
if find_codor; then say "Codor is installed."; else bad "Codor is missing, so messages cannot reach the director."; fi
/usr/bin/python3 -I -c 'import requests' 2>/dev/null || bad "Python's requests library is missing (sudo apt install python3-requests)."
if cmp -s "$REPO/telegram/bridge.py" "$SHARE/telegram/bridge.py"; then say "The bridge is installed and up to date."
else bad "The bridge is missing or older than this copy: run telegram/install.sh."; fi
if [ ! -f "$PRIVATE/telegram.json" ]; then bad "No bot token yet: run telegram/set-token.sh in your own terminal."
elif [ "$(stat -c %a "$PRIVATE/telegram.json")" != 600 ]; then bad "The token file can be read by others: chmod 600 it."
else say "The bot token is stored privately."; fi
if [ -f "$PRIVATE/chat" ]; then say "A Telegram chat is linked."
else bad "No chat is linked yet: run telegram/pair.sh and send the /start line to your bot."; fi
unit="night-shift-telegram-$NAME.service"
if has_systemd; then
  if systemctl --user is-active --quiet "$unit"; then say "The bridge is listening."
  elif [ "$(systemctl --user show -p ExecMainStatus --value "$unit" 2>/dev/null)" = 78 ]; then
    bad "The bridge stopped itself: bad private settings, or another computer or a webhook is using this bot."
  else bad "The bridge is not running."; fi
elif running telegram; then say "systemd is off; the bridge is listening from the start script."
else bad "systemd is off and the bridge is not running: run .night-shift/start.sh."; fi
say "Voice notes are off; they arrive as files to listen to."
exit $ok
