# Shared by the telegram, director and prompts part scripts (bash). Each takes the project folder as its argument.
set -euo pipefail
umask 077

say() { printf '%s\n' "$*"; }
fail() { printf '%s\n' "$*" >&2; exit 1; }

NAME_RE='^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$'
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)

load_project() {
  [ $# -eq 1 ] && [ -d "$1" ] || fail "Give exactly one argument: the project folder."
  PROJECT=$(cd "$1" && pwd -P)
  case $PROJECT in *%*) fail "The project path contains a percent sign, which the timers cannot handle.";; esac
  command -v python3 >/dev/null || fail "python3 is missing; install it and run this again."
  CFG="$PROJECT/.night-shift/config.json"
  [ -f "$CFG" ] || ask_config
  local values
  values=$(python3 -I -c 'import json, re, sys
c = json.load(open(sys.argv[1]))
v = [c.get(k) for k in ("project", "channel", "director", "owner")]
if not all(isinstance(x, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", x) for x in v):
    raise SystemExit(1)
print(*v, sep="\n")' "$CFG" 2>/dev/null) ||
    fail "$CFG must hold plain names for project, channel, director and owner."
  { read -r NAME; read -r CHANNEL; read -r DIRECTOR; read -r OWNER; } <<<"$values"
  SHARE="$HOME/.local/share/night-shift/$NAME"
  PRIVATE="$HOME/.config/night-shift/$NAME"
  STATE="$HOME/.local/state/night-shift/$NAME"
  UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
}

# Only reached when a part is run by itself, before the main installer wrote the settings.
ask_config() {
  [ -t 0 ] || fail "No settings file yet: run the main installer first, or create $CFG with project, channel, director and owner."
  local name channel director owner guess v
  guess=$(basename "$PROJECT" | tr -c 'A-Za-z0-9_.\n-' '-')
  read -rp "Short project name [$guess]: " name; name=${name:-$guess}
  read -rp "Codor channel [$name]: " channel; channel=${channel:-$name}
  read -rp "Director's handle in that channel [director]: " director; director=${director:-director}
  read -rp "Your own handle in that channel: " owner
  for v in "$name" "$channel" "$director" "$owner"; do
    [[ $v =~ $NAME_RE ]] || fail "Use only letters, digits, dot, dash and underscore."
  done
  mkdir -p "$PROJECT/.night-shift"
  printf '{"project":"%s","channel":"%s","director":"%s","owner":"%s","parts":[]}\n' "$name" "$channel" "$director" "$owner" >"$CFG"
  ignore_settings
}

ignore_settings() {
  local common
  common=$(git -C "$PROJECT" rev-parse --git-common-dir 2>/dev/null) || return 0
  case $common in /*) ;; *) common="$PROJECT/$common";; esac
  mkdir -p "$common/info"
  grep -qxF '.night-shift/' "$common/info/exclude" 2>/dev/null || printf '.night-shift/\n' >>"$common/info/exclude"
}

find_codor() {
  CODOR=$(command -v codor || true)
  if [ -z "$CODOR" ] && [ -x "$HOME/.local/bin/codor" ]; then CODOR="$HOME/.local/bin/codor"; fi
  [ -n "$CODOR" ]
}

# PATH for background services: they do not read your shell profile.
service_path() {
  local node extra=""
  node=$(command -v node || true)
  if [ -n "$node" ]; then extra="$(dirname "$node"):"; fi
  if find_codor; then extra="$(dirname "$CODOR"):$extra"; fi
  printf '%s' "${extra}/usr/local/bin:/usr/bin:/bin"
}

# put DEST MODE, content on stdin. Returns 1 when the file already held exactly that.
put() {
  local tmp
  mkdir -p "$(dirname "$1")"
  tmp=$(mktemp "$1.XXXXXX")
  cat >"$tmp"
  chmod "$2" "$tmp"
  if [ -f "$1" ] && cmp -s "$tmp" "$1"; then rm -f "$tmp"; chmod "$2" "$1"; return 1; fi
  mv "$tmp" "$1"
}

has_systemd() {
  [ -z "${NIGHT_SHIFT_NO_SYSTEMD:-}" ] && [ -d /run/systemd/system ] && systemctl --user show-environment >/dev/null 2>&1
}

# Without systemd: one small script per service, all run by <project>/.night-shift/start.sh
start_script() {
  local name=$1 cmd
  shift
  cmd=$(printf '%q ' "$@")
  put "$SHARE/start.d/$name.sh" 700 <<EOF || true
#!/usr/bin/env bash
pidfile=$(printf '%q' "$STATE/$name.pid")
if [ -f "\$pidfile" ] && kill -0 "\$(cat "\$pidfile")" 2>/dev/null; then echo "$name is already running."; exit 0; fi
mkdir -p $(printf '%q' "$STATE")
export PATH=$(printf '%q' "$(service_path)")
cd $(printf '%q' "$PROJECT") || exit 1
nohup $cmd >>$(printf '%q' "$STATE/$name.log") 2>&1 </dev/null &
echo \$! >"\$pidfile"
echo "$name started."
EOF
  put "$PROJECT/.night-shift/start.sh" 700 <<EOF || true
#!/usr/bin/env bash
# systemd is off on this computer: run this after each restart to start the background services.
for f in $(printf '%q' "$SHARE/start.d")/*.sh; do [ -f "\$f" ] && bash "\$f"; done
EOF
}

running() {
  local pid
  pid=$(cat "$STATE/$1.pid" 2>/dev/null) || return 1
  kill -0 "$pid" 2>/dev/null && tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -qF -- "$SHARE"
}

stop_service() {
  if running "$1"; then kill "$(cat "$STATE/$1.pid")" 2>/dev/null || true; fi
  rm -f "$STATE/$1.pid" "$STATE/$1.log" "$SHARE/start.d/$1.sh"
  if ! ls "$SHARE"/start.d/*.sh >/dev/null 2>&1; then rm -f "$PROJECT/.night-shift/start.sh"; fi
}

tidy() { rmdir "$SHARE/start.d" "$SHARE" "$STATE" "$HOME/.local/share/night-shift" 2>/dev/null || true; }
