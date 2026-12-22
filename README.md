# Night Shift

Self-installable quota pacing and overnight agent tooling for **Claude Code**, **Codex**, and **Gemini / Antigravity (`agy`)**.

## What it does

When you run one or more coding agents for hours at a time, they can burn through a 5-hour or 7-day subscription limit long before it resets, leaving you locked out.

Night Shift installs a lightweight `PreToolUse` hook into your project. Before an agent runs a tool, the hook checks your real account usage meter (cached and refreshed at most once every 5 minutes), measures how much quota each start actually costs, and pauses inside the hook just long enough to spread work smoothly to the reset while keeping a reserve below 100%.

- **Works standalone for pacing.** You do not need Codor or any background daemon to pace Claude Code, Codex, or Gemini/AGY.
- **Merges safely into existing configs.** Existing hooks and settings in `.claude/settings.json`, `.codex/hooks.json`, and `.agents/hooks.json` are preserved and backed up byte-for-byte.
- **Idempotent and reversible.** Running the installer twice changes nothing. Running `uninstall` restores your original files.
- **Cross-platform.** Pacing runs on Linux, Ubuntu under Windows (WSL, with or without `systemd`), and macOS.

## Parts

- **Quota pacing** (`tools/production-pace.mjs` and hooks). Works by itself. Linux, Ubuntu under Windows, macOS.
- **Telegram bridge** (`telegram/`). Text your director from your phone and get its replies, pictures and films.
  Needs Codor. Linux and Ubuntu under Windows.
- **Director tools** (`director/`). An hourly check on the director as a real timer, a watch on the computer, and a
  lock so graphics jobs take turns. The hourly check needs Codor. Linux and Ubuntu under Windows.
- **Director and worker rules** (`prompts/`). One queue, no fixed roles, handbacks, reviews, no approval gates.
  Written for Codor.

- **Approve-all hook** (`tools/approve-all.mjs`). Lets unattended Claude Code agents run any command without asking.
  Off unless you name it. Works by itself. Linux, Ubuntu under Windows, macOS. See [Approve-all](#approve-all).

`install.sh` installs any of them: pick the parts when it asks. Part names are `pacing`, `telegram`, `director`,
`prompts` and `approvals`. See also [The other parts](#the-other-parts).

## Requirements

- **Node.js 22.18 or newer**
- Whichever signed-in agent CLI(s) you want to pace:
  - **Claude Code:** reads `~/.claude/.credentials.json` on Linux/WSL (or macOS Keychain when using Claude Code on macOS).
  - **Codex:** queries `codex app-server --stdio` for rate-limit status.
  - **Gemini / Antigravity:** queries `agy usage --json`.
- **Git** is recommended (pacing state is shared across linked worktrees in `.git/production-pace`), but not required (non-git folders use `.night-shift/pace`).

## Install

Clone Night Shift anywhere on your machine, then run its installer from inside your project folder:

```sh
git clone <repo-url> night-shift
cd /path/to/your-project
/path/to/night-shift/install.sh
```

The installer asks a few plain questions (which parts to install, which providers to wire, optional Codor channel exemption, reserves, and whether to turn pacing on right away), installs `tools/production-pace.mjs`, merges the hook entries into your project settings, backs up every modified file under `$XDG_STATE_HOME/night-shift` (default `~/.local/state/night-shift`), and runs `check`.

For non-interactive setup (for example in scripts):

```sh
/path/to/night-shift/install.sh --yes --providers claude,codex --reserve-5h 10 --enable
```

**Important for Codex users:** Codex skips unreviewed project hooks until you approve them once. After installing, open your project in Codex and run `/hooks` to review and trust `.codex/hooks.json`.

**Already-running sessions:** Claude Code's settings file watcher normally picks up hook edits automatically (so running Claude sessions may pick up `PostToolBatch` without restarting, and the pacer handles both cases). Codex and AGY cache hook commands at session start, so start a fresh session (or reload an older client) after installing to make sure the 900-second hook timeout takes effect.

## Everyday commands

From inside your project folder:

```sh
# Turn adaptive pacing on (recommended)
node tools/production-pace.mjs on auto

# Turn pacing on with a 5-second minimum gap between starts (1-10 s)
node tools/production-pace.mjs on 5

# Turn pacing off immediately (releases waiting hooks)
node tools/production-pace.mjs off

# Check current status, measured cost per start, delays, and next opening (no live network probe)
node tools/production-pace.mjs status

# Refresh all provider meters and show a 30-minute budget summary (1-300 min)
node tools/production-pace.mjs 30

# Adjust per-provider settings (takes effect on the next start, no restart needed)
node tools/production-pace.mjs set claude reserve-5h 10
node tools/production-pace.mjs set claude reserve-7d 5
node tools/production-pace.mjs set claude min-delay 15
node tools/production-pace.mjs set claude max-delay 600
node tools/production-pace.mjs set claude weekly monitor     # or enforce
node tools/production-pace.mjs set claude target 2027-02-10T20:00
node tools/production-pace.mjs set claude reserve-5h default # reset one setting
```

Installer management commands (from inside your project folder):

```sh
# Plain-English check of what works and what is missing
/path/to/night-shift/install.sh check

# Re-run safely (changes nothing if already up to date)
/path/to/night-shift/install.sh --yes

# Put everything back as it was before installation
/path/to/night-shift/install.sh uninstall
```

## The other parts

```sh
/path/to/night-shift/install.sh --yes --parts pacing,telegram,director,prompts \
  --project-name my-app --channel my-app --director lead --owner you --enable
```

They share one settings file, which the installer writes, `<project>/.night-shift/config.json`:

```json
{"project": "my-app", "channel": "my-app", "director": "lead", "owner": "you", "parts": []}
```

`channel`, `director` and `owner` are your Codor channel and the two handles in it. Each install keeps
`.night-shift/` out of git. Each folder also has three scripts of its own that take the project folder as their
only argument. All are safe to run twice:

```sh
bash /path/to/night-shift/director/install.sh   /path/to/your-project
bash /path/to/night-shift/director/check.sh     /path/to/your-project
bash /path/to/night-shift/director/uninstall.sh /path/to/your-project
```

Swap `director` for `telegram` or `prompts`. Run from a terminal without a settings file, a script asks for the
four names and writes it. `install.sh check` and `install.sh uninstall` cover every installed part.

### Telegram

1. Make a bot with BotFather in Telegram. **Only one computer may listen to a bot**, so give each computer its own.
2. `bash telegram/install.sh <project>`
3. `bash telegram/set-token.sh <project>` in your own terminal. The token is typed at a hidden prompt, stored in
   `~/.config/night-shift/<project>/telegram.json` where only you can read it, and appears nowhere else.
4. `bash telegram/install.sh <project>` again, which starts the bridge.
5. `bash telegram/pair.sh <project>`, then send the `/start` line it prints to your bot.

Your messages reach the director as Codor posts. The director answers with
`.night-shift/telegram send` (text on standard input, or `send --photo PATH` and `send --video PATH` for files
under the project's `artifacts/`). `.night-shift/telegram status` shows the queue. Needs Python's `requests`
(`sudo apt install python3-requests`); `ffprobe` is used for film sizes if present.

Uninstalling removes the saved token, the chat link and the message queue.

The service also asks systemd to keep the rest of your home folder read-only. Ubuntu can skip that for user
services without saying so (it did on the laptop this was tested on), so do not count on it as protection.

### Director tools

- The hourly check posts one short reminder that mentions the director.
- `.night-shift/watch` runs until memory, disk, heat or graphics memory stays past its limit, or a Telegram message
  is stuck, then exits saying why. The director keeps it running. `--once` checks right now.
- `.night-shift/gpu-turn COMMAND` runs one graphics job at a time on the computer and waits up to 30 minutes.

### Rules

The install writes `.night-shift/prompts/director.md` and `worker.md` with your names filled in. Tell each agent to
read its file. Your own `CLAUDE.md` is left alone.

### Approve-all

Even with permissions bypassed, Claude Code still stops to ask about some commands, and an agent working overnight
then waits for you until morning. This hook answers those cards with "allow".

**It lets agents run any command without asking you. Use it only on your own computer, in a project you trust.**

```sh
cd /path/to/your-project
/path/to/night-shift/install.sh --yes --parts approvals            # turn it on for this folder
/path/to/night-shift/install.sh uninstall --parts approvals        # turn it off again
```

- **What it approves:** every permission card in Claude Code sessions that belong to this folder and were started with
  permissions bypassed (`claude --dangerously-skip-permissions`, or an agent set up that way).
- **What still comes to you:** questions, plan approvals, every card in a session with normal permissions, and every
  card in any other folder. Your `deny` rules still hold.
- **Where it lives:** `.claude/settings.local.json` and `.night-shift/approve-all.mjs`, both kept out of git, so nobody
  else who uses the project gets it.
- Codex and Gemini have their own approval settings; this doesn't change them.

### Without systemd, and on Windows

Where systemd is off, run `.night-shift/start.sh` after each restart to start the bridge and the hourly check; the
check scripts say so. Started that way, a service that crashes stays down until you run it again. Under Windows, Ubuntu stops when its last terminal closes, even with systemd on, so keep one
open. On a Linux machine you log out of, `loginctl enable-linger` keeps user services running.

## Sharing one account across two computers

Because each computer keeps only local pacing state (no shared coordinator server), we simulated two independent computers sharing one upstream account across full 5-hour windows and right across a 5-hour reset (`npm run sim`).

- **Once both computers have measured a window (including right after every 5-hour reset):** each machine keeps its own step price separate from outside usage (anchored on busy stretches, bounded against slow-step inflation, and cross-checked against local Claude token logs), slows down gently when ahead (never below half of remaining-budget pace until the last 5 points), and caps waits between steps at **60 seconds** by default before the last 5 points so neither machine stalls when the other is busier. Across steady-state, synchronized-probe, 4-minute billing-lag, asymmetric (8 vs 2 agents), and heavy-load scenarios:
  - With a **5-point reserve** (95% ceiling): post-reset peak reached **96.0%** (never hit 100%).
  - With a **10-point reserve** (90% ceiling): post-reset peak reached **90.4%** (never hit 100%).
- **The catch — a brand-new unpriced second computer joining late in a busy window:** before a fresh install has seen its first 5-minute meter rise, it allows up to 30 unconfirmed starts at 5-second spacing. If you turn on a brand-new second computer while the first computer is already above ~80% on heavy turns (`0.50–1.00` points/call), those unpriced starts can push usage to **98.5%–100%** (hitting hard lockout on `1.00` pt/call turns even with a 10-point reserve).
- **Recommended practice for two computers:** set `reserve-5h 10` on both machines, and bring a brand-new second machine online early in a fresh 5-hour window (or set `min-delay 60` for the first 10 minutes until its first meter refresh measures the real cost per start).

## What it can't do

- **Voice notes are not transcribed.** This package does not install the speech model; they arrive as files.
- **The bridge and director tools do not run on macOS.**
- **Not yet tried on a real second computer.** The bridge and director tools pass their tests with a fake Telegram,
  Codor and systemd. They have not been run under Windows, or against a real bot from this package.

- **No cross-machine lock.** Two computers sharing one account do not talk to each other; synchronized probes near the ceiling can drift ~0.5–1.0 points past the reserve, and an unpriced new machine joining late on heavy turns can overrun 100% (see above).
- **Cannot stop unhooked usage.** Web chats, mobile apps, or other folders without the hook still spend your account quota. Night Shift detects that external usage on its next 5-minute refresh and slows hooked agents down, but it cannot block tools outside its hooks.
- **Cannot override provider limits.** Real usage limits reported by the provider always hold until reset. When a usage probe fails or returns `401`/`403`/`429`, Night Shift backs off probing (respecting `Retry-After`); Claude and Gemini continue at their last pace using a running estimate and pause 5 points before the limit, while Codex pauses immediately on failed reads to protect paid credits.
- **Pacing cannot grant extra permissions.** The pacing hook only waits or denies (`PACING DEFER`). Only the separate [approve-all part](#approve-all) approves anything, and only if you install it.
- **Cannot auto-trust Codex hooks.** Codex requires you to approve `.codex/hooks.json` once via `/hooks`.

## Development & checks

From the Night Shift repository:

```sh
npm test        # Full pacer, installer, hygiene, and two-computer test suite
npm run hygiene # Verify no tokens, emails, local paths, databases, or logs exist in files or git history
npm run sim     # Run the two-computer 5-hour shared-account simulation
```
