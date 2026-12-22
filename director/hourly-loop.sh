#!/usr/bin/env bash
# The hourly check where systemd is off. Same arguments as hourly.sh.
here=$(dirname "$0")
trap 'kill "$nap" 2>/dev/null; exit 0' TERM
while true; do
  sleep $((3600 - $(date +%s) % 3600)) &
  nap=$!
  wait "$nap"
  timeout 45 bash "$here/hourly.sh" "$@" || echo "$(date): the hourly check could not post"
done
