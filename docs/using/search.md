---
title: Search
description: Search code, commits, issues and pull requests in a repository, and find repositories and your own work across them.
order: 60
---

# Search

Search instead of cloning. Each repository searches its own code, commits, issues and pull requests;
across repositories you find repositories, and the issues and pull requests that involve you. The
API is GitHub's, so `gh api` and Octokit work.

## In a repository

Use the search box on a repository's pages, and choose **Code**, **Commits**, **Issues** or
**Pull requests**.

![Code search in a repository](../shots/search-code.webp)

- **Code** searches the default branch. Narrow it with `path:src/`, `language:`, `extension:`,
  `"exact phrases"`, `/regular expressions/`, `NOT` and `OR`.
- **Commits** search messages, with `author:`, `author-email:`, `merge:false` and dates.
- **Issues** and **pull requests** take `is:open`, `label:`, `no:assignee`, `author:`,
  `assignee:`, `mentions:`, `review-requested:`, `involves:` and `in:comments`, with a login or
  `@me`.

Code and commit searches take up to four more repositories you can read, each named with
`repo:owner/name`, and `fork:only` keeps the forks among them. `org:` and `user:` aren't searched
here yet: the page says when it leaves one out.

The code index follows the default branch a few seconds after each push or merge. Other branches
aren't searched: fetch them and `git grep`.

## Across repositories

githost's **Search** page finds **repositories** you can read (`in:name`, `pushed:>2026-01-01`,
`org:`) and the issues and pull requests **involving you**, across every repository, with no
repository to name.

## From the API

Code, commit, and issue search name the repositories they look in: `repo:owner/name`, up to five
per query. Without one, the answer is 422, and its message says what to add.

```sh
curl -s -G -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github.text-match+json" \
  "$GITHOST/api/v3/search/code" --data-urlencode 'q=parseConfig repo:acme/notes path:src/' \
  | jq -r '.items[] | .path + ": " + (.text_matches[0].fragment // "")'
```

| Search | Ask |
|---|---|
| Code | `GET /api/v3/search/code?q=parseConfig repo:acme/notes` |
| Commits | `GET /api/v3/search/commits?q=fix repo:acme/notes merge:false` |
| Issues and pull requests | `GET /api/v3/search/issues?q=is:pr is:open repo:acme/notes` |
| Your own work, anywhere | `GET /api/v3/search/issues?q=involves:@me is:open` |
| Repositories | `GET /api/v3/search/repositories?q=parser in:name` |

Issues and pull requests are searchable as soon as they're written. To know whether a push is
searchable yet, compare `GET /api/v3/search/index/<owner>/<repo>`'s `indexed` with the commit you
pushed. `incomplete_results: true` means an index is still being built or the search ran out of
time: ask again in a moment.

An agent with githost's [MCP server](../api/mcp.md) has code search as the `search` tool.

## Related

- [Code search in the API](../api/code.md#code-search-apiv3-githubs-shapes): every qualifier and
  limit.
- [Issues](issues.md) and [Pull requests](pull-requests.md)
