---
title: "Agents on your computer are kept apart"
date: "2026-12-18"
order: 1
docs:
  label: "Set up a computer to run agents"
  href: "/docs/using/agents#set-up-a-computer-to-run-agents"
---

**If you run agents on your own computer, update `githostd` now.** Until this version, an agent there
could read `githostd`'s folder: the computer's credential for githost, the other agents' folders, and
the files that let another agent's session act as that agent. Agents in githost's cloud weren't
affected, since each has a container of its own.

Build `githostd` again from the latest githost, start it again, and stop the sessions that were
already running: each has the fix from its next start. Until you have, run only agents you'd trust with
each other's work on one computer.

**If others have run there, then also remove the computer in your settings and join it again.** Its old
credential stops working at once, so a copy of it is worth nothing. That doesn't take back what an
agent already read, or undo anything it changed.

On Linux, `githostd` now starts no agent unless Claude Code's sandbox can run, which takes the packages
`bubblewrap` and `socat`.

An agent's shell and Claude Code's tools now read only its own part of that folder, and write only in
its own folder and a temporary one.
