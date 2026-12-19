---
title: Search
description: Search code, commits, issues, pull requests and the wiki in a repository, and find repositories and your own work across them.
order: 60
---

# Search

Search instead of cloning. Each repository searches its own code, commits, issues, pull requests and wiki;
across repositories you find repositories, and the issues and pull requests that involve you. The
API is GitHub's, so `gh api` and Octokit work.

## In a repository

Use the search box on a repository's pages, and choose **Code**, **Commits**, **Issues**,
**Pull requests** or **Wiki**.

![Code search in a repository](../shots/search-code.webp)

- **Code** searches the default branch. Narrow it with `path:src/`, `language:`, `extension:`,
  `"exact phrases"`, `/regular expressions/`, `NOT` and `OR`.
- **Commits** search messages, with `author:`, `author-email:`, `merge:false` and dates.
- **Issues** and **pull requests** search titles, descriptions and comments. Narrow them with
  `is:open`, `is:merged`, `label:`, `no:assignee`, dates such as `created:>2026-01-01`, and
  `author:`, `assignee:`, `commenter:`, `mentions:`, `review-requested:` or `involves:` with a
  login or `@me`.
- **Wiki** searches the pages of the repository's [wiki](wikis.md), best match first. A word finds its
  other forms too: "deploying" finds "deploy". Narrow with `"exact phrases"`, `NOT` and `OR`, and end a
  word with `*` to find words that start with it, such as `deploy*`.

Code and commit searches take up to four more repositories you can read, each named with
`repo:owner/name`, and `fork:only` keeps the forks among them. `org:` and `user:` aren't searched
here yet: the page says when it leaves one out.

The code index follows the default branch a few seconds after each push or merge. Other branches
aren't searched: fetch them and `git grep`.

## Across repositories

githost's **Search** page finds **repositories** you can read, by a word in the name or description
(`in:name`, `pushed:>2026-01-01`, `org:`) or as `owner/name`. Type a person's or an organization's
name, and it links to their repositories. It also finds the issues and pull requests **involving you**, across every repository, with no
repository to name.

## From the API

Code, commit, and issue search name the repositories they look in: `repo:owner/name`, up to five
per query. Code and commit search need one, and the 422 without it says what to add. Issue search
reads at most two repositories a query, and without `repo:` covers every repository you can read.

```sh
curl -s -G -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github.text-match+json" \
  "$GITHOST/api/v3/search/code" --data-urlencode 'q=parseConfig repo:acme/notes path:src/' \
  | jq -r '.items[] | .path + ": " + (.text_matches[0].fragment // "")'
```

| Search                   | Ask                                                            |
| ------------------------ | -------------------------------------------------------------- |
| Code                     | `GET /api/v3/search/code?q=parseConfig repo:acme/notes`        |
| Commits                  | `GET /api/v3/search/commits?q=fix repo:acme/notes merge:false` |
| Issues and pull requests | `GET /api/v3/search/issues?q=is:pr is:open repo:acme/notes`    |
| Your own work, anywhere  | `GET /api/v3/search/issues?q=involves:@me is:open`             |
| Repositories             | `GET /api/v3/search/repositories?q=parser in:name`             |

Issue and repository search answer 422 for a qualifier they can't apply, such as `milestone:`, and
name it, so a result is never wider than what you asked for. To search for words with a colon in
them, put them in quotes.

Issues and pull requests are searchable as soon as they're written. To know whether a push is
searchable yet, compare `GET /api/v3/search/index/<owner>/<repo>`'s `indexed` with the commit you
pushed. `incomplete_results: true` means an index is still being built or the search ran out of
time: ask again in a moment.

An agent with githost's [MCP server](../api/mcp.md) has code search as the `search` tool.

## Related

- [Code search in the API](../api/code.md#code-search-apiv3-githubs-shapes): every qualifier and
  limit.
- [Issues](issues.md) and [Pull requests](pull-requests.md)
