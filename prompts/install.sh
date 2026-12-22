#!/usr/bin/env bash
# Director and worker rules, filled with this project's names. Safe to run twice.
. "$(dirname "$0")/../director/common.sh"
load_project "$@"
ignore_settings
for role in director worker; do
  sed -e "s/{{DIRECTOR}}/$DIRECTOR/g" -e "s/{{OWNER}}/$OWNER/g" -e "s/{{CHANNEL}}/$CHANNEL/g" "$REPO/prompts/$role.md" |
    put "$PROJECT/.night-shift/prompts/$role.md" 600 || true
done
say "Director and worker rules are in .night-shift/prompts/; tell each agent to read its file."
find_codor || say "Codor is not installed yet; the rules assume it."
