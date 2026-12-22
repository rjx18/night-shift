#!/usr/bin/env sh
# Night Shift single-command entrypoint (Linux, WSL Ubuntu, macOS).
# Run inside your project directory:
#   /path/to/night-shift/install.sh
#   /path/to/night-shift/install.sh check
#   /path/to/night-shift/install.sh uninstall
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "Night Shift requires Node.js 22.18 or newer, but 'node' was not found on PATH." >&2
  exit 1
fi

case "${1:-}" in
  install|uninstall|check|pace|help|--help|-h)
    exec node "$SCRIPT_DIR/bin/night-shift.mjs" "$@"
    ;;
  *)
    exec node "$SCRIPT_DIR/bin/night-shift.mjs" install "$@"
    ;;
esac
