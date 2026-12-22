#!/usr/bin/env bash
# Type the bot token at a hidden prompt. It goes into a private file and nowhere else.
. "$(dirname "$0")/../director/common.sh"
load_project "$@"
[ -t 0 ] || fail "Run this yourself in a terminal; the token is typed, never passed in."
find_codor || fail "Codor is missing; install it first."
read -rsp "Bot token from BotFather (hidden): " token; echo
[[ $token =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || fail "That does not look like a bot token; nothing was saved."
mkdir -p "$PRIVATE"; chmod 700 "$HOME/.config/night-shift" "$PRIVATE"
printf '%s' "$token" | python3 -I -c 'import json, os, sys
path, codor, search = sys.argv[1:]
data = {"token": sys.stdin.read(), "codor": codor, "path": search, "voice": False}
fd = os.open(path + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as handle:
    json.dump(data, handle)
os.replace(path + ".new", path)' "$PRIVATE/telegram.json" "$CODOR" "$(service_path)"
token=
unit="night-shift-telegram-$NAME.service"
if has_systemd && systemctl --user is-active --quiet "$unit"; then systemctl --user restart "$unit"; fi
say "Token saved. Now run: bash $REPO/telegram/install.sh $(printf '%q' "$PROJECT")"
