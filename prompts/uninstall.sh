#!/usr/bin/env bash
. "$(dirname "$0")/../director/common.sh"
load_project "$@"
rm -f "$PROJECT/.night-shift/prompts/director.md" "$PROJECT/.night-shift/prompts/worker.md"
rmdir "$PROJECT/.night-shift/prompts" 2>/dev/null || true
say "Removed the director and worker rules."
