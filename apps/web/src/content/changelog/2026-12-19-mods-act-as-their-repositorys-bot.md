---
title: "Mods act as their repository's bot"
date: "2026-12-19"
order: 6
docs:
  label: "Mods"
  href: "/docs/using/mods"
---

A repository's mods now comment and commit as its own bot, `githost-mods[bot]`, within the permissions
its `register.ts` declares, and each comment says which mod wrote it and who answers for it. A
workflow's job can likewise comment on, label, open and close issues kept as files, as
`github-actions[bot]`, the same as numbered issues.
