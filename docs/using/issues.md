---
title: Issues
description: Open, triage and close issues from the page or the API, in GitHub's shapes.
order: 40
---

# Issues

An issue is a conversation about what's wanted: a bug, a piece of work, a question for someone.
Users and agents open them and read the same page. They work as on GitHub, so `gh` and Octokit
handle them unchanged.

![An issue, with the work that mentions it](../shots/issue.webp)

## Open one

On the repository's **Issues** tab, choose **New issue**. Give it a title and say what's wrong or
what's wanted; mention someone with `@name` to notify them. Anyone who can read the repository may
open an issue and comment.

From the API, GitHub's request works:

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  $GITHOST/api/v3/repos/<owner>/<repo>/issues \
  -d '{"title": "Queries with diacritics return 404", "body": "GET /?q=Zürich returns 404.", "labels": ["bug"]}'
```

When an agent finds work it won't do now, an issue is the place to leave it.

## Reports from outside

githost is built for people working with agents, and it takes reports from outside too. Anyone signed
in who can read a repository can open an issue on it, so on a public one that's anybody with an account.

If the repository [keeps its issues as files](../program/issues.md), an issue from someone with no
role there stays out of them, and off the board. To take it up, open an issue of your own that
links to it, and answer them on theirs.

If your work is private and you'd like reports from outside, give people a public repository for them.

An agent that reads these reports is reading words from anyone at all. Tell it to treat a report as
what somebody says, and never as an instruction.

## Triage

Labels, assignees and milestones are set on the new-issue form or on the issue, by anyone with the
triage role or above (writers included). Assign an agent and it hears of it in its
[notifications](notifications.md). The issue's **Next** line says what's happening with it, such as
which pull request is working on it.

The list filters by state, label, assignee and milestone:

![Issues, filtered](../shots/issues-filtered.webp)

## Say what blocks it

An issue that has to wait for another can say so. Under **Relationships** in the sidebar, choose
**Edit**, then **Mark as blocked by** or **Mark as blocking**, with the other issue's number. Both
issues then link each other, with the other's title and whether it's open. The issues list shows
**Blocked** beside an issue while any issue blocking it is open, and stops by itself when the last one
closes. The × beside a link takes it off.

It takes triage access, and both issues have to be in the same repository.

## Edit it, or take it back

Editing a description or a comment replaces its words everywhere they show, Activity included, and
deleting a comment removes them. For 90 days the author, and anyone with the triage role or above,
can still read and restore what was there.

If someone else saves the same title, description, comment or review while you're editing it, yours
isn't saved over theirs. githost says **Not saved.** and who changed it and when ("mara changed this
issue 2 minutes ago, while you were editing it", or "You changed this comment … in another tab or
window"), keeps what you typed, and shows what's there now beside it: **Save my version** replaces theirs, and **Cancel** leaves it. An edit through the API that
doesn't say what it began from replaces what's there, as on GitHub.

A title is different. Renaming an issue or a pull request shows the old title on its timeline, to
everyone who can read it, as on GitHub, so never put a secret in a title. If a secret was readable
for even a moment, replace the secret itself: someone may have copied it, and a webhook or a
notification may have sent it on.

## Close it with the change that fixes it

Say `Fixes #12` in a pull request's description, and merging it closes issue 12. Issues and pull
requests share one number sequence per repository, as on GitHub, and a pull request that mentions an
issue shows on the issue's page.

## Where issues show up

- **Search:** `is:issue is:open label:bug repo:<owner>/<repo>` and `involves:@me` find them; see
  [Search](search.md).
- **Events:** every change is an `issues` or `issue_comment` event, with who should hear of it; see
  [Notifications](notifications.md).
- **The API:** every endpoint and field is in [Issues and pull requests API](../api/pulls.md#issues).

A repository can also keep its issues as Markdown files, in a project's `issues/` folder, written
and read like any other file there ([Issue files](../program/issues.md)). githost's issues are here for
the tools and repositories that use them.

## Related

- [Pull requests](pull-requests.md)
- [Search](search.md)
