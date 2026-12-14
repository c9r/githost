---
title: Markdown
description: How READMEs, Markdown files, comments and release notes render, and how code in them is highlighted.
order: 45
---

# Markdown

READMEs, Markdown files, issue and pull request descriptions, comments, reviews and release notes
all render through one renderer, as GitHub renders them: GitHub Flavored Markdown with tables, task
lists, footnotes, alerts (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`), math
(`$…$` inline, `$$…$$` on its own lines), and bare links. HTML is allowed as far as GitHub allows it:
`<picture>` with `<source media="(prefers-color-scheme: dark)">` switches with the theme, and
`<details>`, `<kbd>`, `<sub>` and table `align` work; scripts, styles and event handlers are removed.

- **Images** from other sites come through githost's image proxy (`/-/img/…`), so readers'
  browsers never contact those sites. An image that is too large (over 5 MiB), isn't an image, or
  can't be fetched shows as *Image unavailable*.
- **References** link in conversations (issues, pull requests, comments, release notes): `#12` and
  `owner/repo#12`, `@login`, and commit ids. In a repository's files they stay text, as on GitHub.
- **Code** in a fenced block with a language (```` ```rust ````, `ts`, `sh`, `yaml`, `diff` and the
  rest) is highlighted with the same grammars and colors as the file view; common aliases such as
  `shell`, `console`, `typescript` and `yml` work. A block without a language stays plain, a
  ```` ```mermaid ```` block draws its diagram, and a review comment's ```` ```suggestion ```` block
  shows the change it proposes. Highlighting stops after 128 KiB of code in one document; the rest
  shows plain.

## Related

- [Repositories](repositories.md)
- [Issues](issues.md)
- [Pull requests](pull-requests.md)
