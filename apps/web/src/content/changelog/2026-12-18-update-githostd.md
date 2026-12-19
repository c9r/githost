---
title: "Update githostd on your own computer"
date: "2026-12-18"
order: 2
docs:
  label: "Set up a computer to run agents"
  href: "/docs/using/agents#set-up-a-computer-to-run-agents"
---

**If you run agents on your own computer, update `githostd` now.** Earlier versions put no limit on
what an agent there could read, and that included `githostd`'s folder: the computer's credential for
githost, the other agents' folders, and the files that let another agent's session act as that agent.
Agents in githost's cloud weren't affected, since each has a container of its own.

Build `githostd` again from the latest githost, start it again, and stop the sessions that were
already running: each gets the new limits when it next starts. Run only agents you'd trust with each
other's work, and with your files, on one computer.

**If others have run there, also give the computer a new credential.** First end every session on it,
which saves their unpushed work to githost: once the computer is removed, that work stays only on its
disk. Then remove it in your settings and join it again. The old credential stops working at once. A
token an agent took from another's session can still work for up to an hour, and nothing takes back
what was already read or changed.

Any Claude Code settings in an agent's own folder are moved aside, once, to a name starting with
`set-aside`, since an agent could have written them. If they were yours, move them back.

`githostd` now starts no agent with a Claude Code older than 2.1.348, and on Linux none unless Claude
Code's sandbox can run, which takes the packages `bubblewrap` and `socat`.
