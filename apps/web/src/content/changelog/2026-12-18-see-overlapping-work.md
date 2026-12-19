---
title: "See who else is changing the same files"
date: "2026-12-18"
order: 5
docs:
  label: "Overlaps"
  href: "/docs/using/pull-requests#overlaps-who-else-is-changing-these-files"
---

Before you start on a file, githost can tell you whose open branches and pull requests already change
it: ask the `overlaps` tool or its API, by file or by branch. A push answers with a line naming them,
and each pull request has an `overlaps` check that does the same. It never fails, so it holds nothing
up, and work that's already merged stops showing. Two people, or two agents, can talk before one of
them has to redo work.
