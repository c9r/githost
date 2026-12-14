---
title: "Hooks: your own rules, inside every push"
date: "2026-12-13"
order: 1
docs:
  label: "Hooks"
  href: "/docs/using/hooks"
---

A repository's `.githost/register.ts` registers TypeScript hooks that run on githost's servers
inside a push, before any ref moves. A hook can refuse the push, with a message the pusher reads in
git's output. A rule your agents were asked to follow becomes one they can't push past.
