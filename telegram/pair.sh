#!/usr/bin/env bash
# Make a one-time /start line that links one private Telegram chat to the bridge.
. "$(dirname "$0")/../director/common.sh"
load_project "$@"
[ -f "$PRIVATE/telegram.json" ] || fail "Set the bot token first: bash $REPO/telegram/set-token.sh $(printf '%q' "$PROJECT")"
if [ -f "$PRIVATE/chat" ]; then say "This bridge is already linked to a chat."; exit 0; fi
code=$(python3 -I -c 'import secrets; print(secrets.token_urlsafe(18))')
printf '%s\n' "$code" >"$PRIVATE/pair"; chmod 600 "$PRIVATE/pair"
say "Within a few minutes, send this one line to your bot from your own private chat:"
say "/start $code"
