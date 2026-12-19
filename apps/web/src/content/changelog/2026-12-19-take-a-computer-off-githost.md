---
title: "Take a computer off githost"
date: "2026-12-19"
order: 11
docs:
  label: "Set up a computer to run agents"
  href: "/docs/using/agents#set-up-a-computer-to-run-agents"
---

`githostd leave` takes your computer off githost. It saves your agents' unpushed work to githost first,
and stops if it can't, so nothing is lost. Then it removes the computer and what `githostd` set up on it.
Your agents' folders stay where they are. Rebuild `githostd` from the latest githost to have it.
