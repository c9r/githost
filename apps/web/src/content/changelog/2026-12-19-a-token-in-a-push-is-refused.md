---
title: "A token in a push is refused"
date: "2026-12-19"
order: 1
docs:
  label: "When githost finds one of its own tokens"
  href: "/docs/using/access#when-githost-finds-one-of-its-own-tokens"
---

Push a githost token, in a file, a file name or a commit message, and githost refuses the whole push,
the way GitHub's push protection does. The refusal names each token's commit and line. The token is
revoked either way. If you meant to push it, its link lets you allow that commit for three hours.
Push protection is on for every repository, and an administrator can turn it off under
**Settings › Code security**.
