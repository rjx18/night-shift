# Install prompt

On the new computer, open Claude Code inside your project folder and paste this. Put your repository's address in
the first line.

```text
Install Night Shift into this project. The repository is <repo-url>.

1. Clone it to ~/night-shift and read its README.md.
2. Ask me which parts I want: pacing, Telegram bridge, director tools (hourly check, machine watch, graphics
   lock), director and worker rules, approve-all hook. Say plainly that the approve-all hook lets Claude agents in
   this folder run any command without asking me, and leave it out unless I say yes. Ask for the project's short name, the Codor channel, the director's handle
   and my handle. Ask whether another computer uses the same AI account or the same Telegram bot.
3. From this project's folder run ~/night-shift/install.sh --yes --parts <my parts> --enable. The part names are
   pacing, telegram, director, prompts, approvals. For telegram, director or prompts add --project-name, --channel, --director and
   --owner with my answers. Add --reserve-5h 10 if another computer shares the account.
4. If I use Codex, tell me to run /hooks in it once to trust the pacing hook.
5. Telegram: only one computer may listen to a bot, so this one needs its own bot (or skip Telegram). Never ask
   me to paste the token here, never read or print it, and never open ~/.config/night-shift. Tell me to run
   ~/night-shift/telegram/set-token.sh <project folder> in my own terminal and wait. Then run install.sh and pair.sh
   from ~/night-shift/telegram with the same folder, and give
   me the /start line to send to the bot.
6. Run ~/night-shift/install.sh check and tell me in plain words what works, what does not, and what I still
   have to do.

Do not push anything or change anything the installer does not need.
```
