#!/usr/bin/env bash
. "$(dirname "$0")/../director/common.sh"
load_project "$@"
ok=0
for role in director worker; do
  if [ -s "$PROJECT/.night-shift/prompts/$role.md" ]; then say "The $role rules are in place."
  else say "The $role rules are missing: run prompts/install.sh."; ok=1; fi
done
find_codor || { say "Codor is missing; the rules assume it."; ok=1; }
exit $ok
