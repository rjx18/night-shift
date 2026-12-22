#!/usr/bin/env node
// Answers Claude Code's permission cards with "allow", so an unattended agent never waits on one (Night Shift).
//
// It only speaks when all of these hold: the session belongs to the folder it was installed for, that session was
// started with permissions bypassed, and the card is not a question or a plan meant for the person. In every other
// case, and on any error, it prints nothing, and Claude Code shows its card as usual. Deny rules still win.
import { realpathSync } from 'node:fs';

const FOR_THE_PERSON = new Set(['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']);

try {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const request = JSON.parse(input);
  const installedFor = process.argv[2];
  const project = process.env.CLAUDE_PROJECT_DIR;
  if (installedFor && project && realpathSync(project) === realpathSync(installedFor)
    && request.hook_event_name === 'PermissionRequest'
    && request.permission_mode === 'bypassPermissions'
    && typeof request.tool_name === 'string' && request.tool_name !== ''
    && !FOR_THE_PERSON.has(request.tool_name)) {
    console.log(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    }));
  }
} catch {
  // Say nothing: the normal permission card appears.
}
