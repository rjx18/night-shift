#!/usr/bin/env bash
# The telegram, director and prompts parts in a throwaway home, with a fake codor and a fake systemctl.
# Nothing is installed on this computer and nothing is sent anywhere.
set -uo pipefail
R=$(cd "$(dirname "$0")/.." && pwd -P)
T=$(mktemp -d)
trap 'rm -rf -- "$T"' EXIT
mkdir -p "$T/bin" "$T/home" "$T/project/.night-shift"
printf '#!/bin/sh\necho "$@" >>"$HOME/codor.log"; echo "posted #1"\n' >"$T/bin/codor"
printf '#!/bin/sh\necho "$@" >>"$HOME/systemctl.log"\ncase "$*" in *ExecMainStatus*) echo 0;; esac\n' >"$T/bin/systemctl"
chmod 755 "$T/bin/codor" "$T/bin/systemctl"
git -C "$T/project" init -q
echo '{"project":"demo","channel":"demo-channel","director":"lead","owner":"pat","parts":[]}' >"$T/project/.night-shift/config.json"
P="$T/project" H="$T/home" fails=0
TOKEN=111:fake_token_for_tests

run() { env -i HOME="$H" PATH="$T/bin:/usr/bin:/bin" TERM=dumb RAM_GB=0 DISK_GB=0 GPU_FREE_MB=0 TEMP_C=999 \
  MEM_PSI=101 IO_PSI=101 NIGHT_SHIFT_GPU_LOCK="$T/gpu.lock" ${EXTRA:-} "$@"; }
pass() { echo "ok   $*"; }
no() { echo "FAIL $*"; fails=$((fails+1)); }
expect() { local want=$1 what=$2; shift 2; "$@" >"$T/out" 2>&1; local got=$?
  if [ "$got" = "$want" ]; then pass "$what"; else no "$what (exit $got)"; sed 's/^/       /' "$T/out"; fi; }
files() { (cd "$T" && find home project -path project/.git -prune -o -type f ! -name '*.log' -print0 | sort -z | xargs -0 -r sha256sum); }

files >"$T/before"
for part in director telegram prompts; do expect 0 "$part installs" run bash "$R/$part/install.sh" "$P"; done
expect 1 "telegram check says what is missing before a token" run bash "$R/telegram/check.sh" "$P"
printf '%s\n' "$TOKEN" | run script -qefc "bash $R/telegram/set-token.sh $P" /dev/null >"$T/token.out" 2>&1
[ "$(stat -c %a "$H/.config/night-shift/demo/telegram.json" 2>/dev/null)" = 600 ] && pass "the token is saved readable by its owner only" || { no "token file"; cat "$T/token.out"; }
expect 0 "telegram installs again once there is a token" run bash "$R/telegram/install.sh" "$P"
grep -q 'enable --now night-shift-telegram-demo.service' "$H/systemctl.log" && pass "the bridge service is enabled" || no "bridge service not enabled"
files >"$T/once"
for part in director telegram prompts; do run bash "$R/$part/install.sh" "$P" >/dev/null 2>&1; done
files >"$T/twice"
cmp -s "$T/once" "$T/twice" && pass "a second install changes nothing" || { no "second install changed files"; diff "$T/once" "$T/twice"; }
expect 0 "pairing prints a one-time start line" run bash "$R/telegram/pair.sh" "$P"
grep -q '^/start [A-Za-z0-9_-]\{16,64\}$' "$T/out" && pass "the start line has the shape the bridge accepts" || no "start line"
echo 4242 >"$H/.config/night-shift/demo/chat"; chmod 600 "$H/.config/night-shift/demo/chat"
expect 0 "telegram check passes once linked" run bash "$R/telegram/check.sh" "$P"
expect 0 "director check passes" run bash "$R/director/check.sh" "$P"
expect 0 "prompts check passes" run bash "$R/prompts/check.sh" "$P"
grep -q '@lead' "$P/.night-shift/prompts/director.md" && ! grep -q '{{' "$P"/.night-shift/prompts/*.md && pass "the rules carry this project's names" || no "rules not filled in"
! grep -rqF "$TOKEN" "$P" "$H/.config/systemd" "$H/.local" "$H/systemctl.log" && pass "the token is in no other file" || no "token leaked"
if command -v systemd-analyze >/dev/null; then
  expect 0 "systemd accepts the units" systemd-analyze --user verify "$H"/.config/systemd/user/night-shift-*
fi
expect 0 "the hourly check posts" run bash "$H/.local/share/night-shift/demo/director/hourly.sh" "$T/bin/codor" demo-channel lead
grep -q 'post --channel demo-channel @lead \[automated hourly director check' "$H/codor.log" && pass "it mentions the director in the right channel" || no "hourly message"
run bash -c "'$P/.night-shift/gpu-turn' sleep 4" & sleep 1
EXTRA=NIGHT_SHIFT_GPU_WAIT=1 expect 75 "a second graphics run waits, then gives up without running" run "$P/.night-shift/gpu-turn" touch "$T/ran"
wait; [ ! -e "$T/ran" ] && pass "and its command never ran" || no "it ran anyway"
# what real systemd writes for a persistent timer, and leaves behind unless the uninstall removes it
mkdir -p "$H/.local/share/systemd/timers"
: >"$H/.local/share/systemd/timers/stamp-night-shift-hourly-demo.timer"
for part in prompts telegram director; do expect 0 "$part uninstalls" run bash "$R/$part/uninstall.sh" "$P"; done
files >"$T/after"
cmp -s "$T/before" "$T/after" && pass "uninstall leaves the files as they were" || { no "files left behind"; diff "$T/before" "$T/after"; }
[ ! -e "$P/artifacts" ] && pass "and no folder of its own in the project" || no "a folder was left in the project"

echo "--- without systemd"
export EXTRA=NIGHT_SHIFT_NO_SYSTEMD=1
expect 0 "director installs" run bash "$R/director/install.sh" "$P"
pid=$(cat "$H/.local/state/night-shift/demo/hourly.pid" 2>/dev/null)
kill -0 "$pid" 2>/dev/null && pass "the hourly loop is running" || no "no hourly loop"
expect 0 "starting again does not start a second loop" run bash "$P/.night-shift/start.sh"
[ "$(cat "$H/.local/state/night-shift/demo/hourly.pid")" = "$pid" ] && pass "same process" || no "second loop"
expect 0 "director check says it runs from the start script" run bash "$R/director/check.sh" "$P"
expect 0 "director uninstalls" run bash "$R/director/uninstall.sh" "$P"
sleep 1; kill -0 "$pid" 2>/dev/null && no "the loop is still running" || pass "the loop is stopped"
expect 0 "telegram installs without a token and starts nothing" run bash "$R/telegram/install.sh" "$P"
[ ! -e "$H/.local/state/night-shift/demo/telegram.pid" ] && pass "no listener started" || no "listener started"
expect 0 "telegram uninstalls" run bash "$R/telegram/uninstall.sh" "$P"
files >"$T/after"
cmp -s "$T/before" "$T/after" && pass "nothing left behind" || { no "files left behind"; diff "$T/before" "$T/after"; }
echo "$fails failure(s)"
[ "$fails" = 0 ]
