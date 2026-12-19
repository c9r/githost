---
title: "Rebuild githostd, and check for files you didn't make"
date: "2026-12-18"
order: 1
docs:
  label: "Set up a computer to run agents"
  href: "/docs/using/agents#set-up-a-computer-to-run-agents"
---

**If you ran `githostd` on your own computer, rebuild it from the latest githost and check for files you
didn't make.** Agents in githost's cloud weren't affected.

Earlier versions of `githostd` let an agent do more than they should have. We saw it on Linux, and not
on a Mac:

- With `permission_mode` set to `bypassPermissions` or `auto`, an agent could read your other Claude
  Code conversations.
- In the modes that edit without asking, an agent could create new files outside its own folder,
  including in your home folder and in folders where programs start when you sign in. It couldn't
  change files that were already there.

The computer's githost credential and the other agents' folders stayed out of reach.

**What to do:**

1. Build `githostd` again from the latest githost, and start it again.
2. Look for files you didn't make: new files directly in your home folder, in `~/.config/autostart` or
   `~/Library/LaunchAgents`, and shell profiles or a `~/.gitconfig` that weren't there before.
3. If an agent ran in `bypassPermissions` or `auto`, assume it could have read your other Claude Code
   conversations.

You don't need to remove the computer and join it again, though you can.

From now on, every session there runs in Claude Code's `acceptEdits` mode, whatever `permission_mode`
says, and `githostd` says so when it starts. Anything that would need approval is refused at once, and
an agent writes files with its shell, inside its own folder.
