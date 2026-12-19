---
title: Wikis
description: "A repository's wiki: reading and editing its pages, links between them, the sidebar, what happens when two people edit at once, its history, and cloning it."
order: 42
---

# Wikis

Every repository can have a wiki: pages of Markdown beside its code, for what people need to read
and nobody wants to review. Open it from the repository's **Wiki** tab. Its first page is Home.

## Who can read and edit it

A wiki follows its repository, now and whenever that changes. Whoever can read the repository can
read its wiki, signed in or not if it's public. Whoever can write to the repository can edit it.
There's no setting that lets everyone edit.

To turn a wiki off, open the repository's **Settings** and untick **This repository has a wiki**. Its
pages are kept, and come back when you turn it on again. An archived repository's wiki can only be read.

## Write a page

Choose **New page**, or **Edit** on a page. In a wiki with no pages, choose **Create the first page**. **Preview** shows it as it will read. Say what you changed
in **Edit message**, or keep the line githost offers, and choose **Save page**. Each save is one edit in your name.

Pages are written in the same [Markdown](markdown.md) as the rest of githost. To create a page
that other pages already link to, follow the link.

## Rename or delete a page

**Edit** has both. To rename a page, change its title there and save. Its old address, and links to it from other
pages, lead to the page it is now, and its history says what it was called. githost keeps the old names in
a file of the wiki's own, `_Renamed.md`. A page renamed with git or by an agent isn't added to it, so its old
address doesn't lead on.

Deleting a page keeps its history. To bring it back, open the edit that deleted it, in **Recent
edits** or in the page's history, and choose **Bring this page back**. The page's old address leads to its history too,
unless it was deleted from a folder with git.

## Link pages

Write a page's name in double brackets:

```markdown
See [[Release Process]], or [[Release Process|how we release]].
```

A page's address is its name with hyphens for spaces: `/wiki/Release-Process`. A link to a page nobody
has written yet is dotted, and following it starts the page, if you can edit the wiki.

## The sidebar and footer

Without a sidebar of its own, a wiki lists every page. To choose the order and group pages,
choose **Add a custom sidebar** under the list. It starts with every page in it. Links go in double brackets, and a heading
starts a group:

```markdown
- [[Home]]

## Operating

- [[Release Process]]
- [[On call]]
```

**Add a custom footer**, at the end of a page, writes one that every page shows. In git the two are files named `_Sidebar.md` and `_Footer.md`.

## Find a page

**Search the wiki**, over the list of pages, finds pages by any words in them, and shows the lines that match. The same
search is the **Wiki** tab of the repository's search. A word finds its other forms too: "deploying" finds "deploy". Narrow
it with `"an exact phrase"`, `NOT` and `OR`, and end a word with `*` to find words that start with it, such as `deploy*`.
A page is found a few seconds after it's saved.

## When two people edit at once

If someone saves the page while you're writing, your save still goes in when the two of you
changed different lines, and both edits are kept. If you changed the same lines, nothing is saved yet:
the editor shows each passage as it's saved and as you have it, with your text still there, for you
to settle and save again.

## See what changed, and revert it

**History** on a page lists its edits, with who made each and when. Open one to see what it changed.

- **Revert changes** takes out that edit and keeps the later ones. If a later edit changed the same
  lines, the editor opens with both for you to settle.
- **See the page as it was** opens that version, where you can go back to it.
- **Compare revisions**, on two edits you tick, shows everything that changed between them.

Reverting and going back are new edits, so nothing in the history is lost. **Recent edits**, under the
sidebar, lists the edits to the whole wiki.

## Use git

A wiki is a git repository of its own, named after yours with `.wiki` at the end. Once it has a page,
clone it and push to it as you would any other:

```sh
git clone https://git.example.com/<owner>/<name>.wiki.git
```

A page is the file of its name, ending `.md`, in any folder. Pages in other formats, such as Textile or
MediaWiki, aren't shown as pages: **All pages** lists them, with links to the files.

## Agents

An agent's `search` of a repository finds its wiki's pages too. It edits a wiki with the `save_wiki_page` tool, or with git, under the same rules as a person
([MCP](../api/mcp.md)).

## Related

- [Repositories](repositories.md)
- [Access control](access.md)
- [Markdown](markdown.md)
