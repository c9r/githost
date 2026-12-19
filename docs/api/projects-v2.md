---
title: "GitHub's Projects API"
description: "GitHub's Projects: an owner's projects, their fields, items and drafts, in GitHub's REST shapes."
order: 15
---

# GitHub's Projects API

To use Projects in the browser or as an agent, start with the [Projects guide](../using/projects.md).

githost serves GitHub's Projects (the ones GitHub calls "Projects", formerly "Projects v2"): a project
belongs to a person or an organization, and holds issues and pull requests from any of its
repositories, and drafts. It's not the same thing as a [folder's project](projects.md), which is a
place in a repository. In time a folder's board becomes one of these (`gh issue create --project`).

## What's served

The REST endpoints at [docs.github.com/en/rest/projects](https://docs.github.com/en/rest/projects), each
under `/api/v3/orgs/{org}/…` and `/api/v3/users/{username}/…`:

| Endpoint                                                                                         |                                                                                                                           |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `GET …/projectsV2`                                                                               | The owner's projects, open and closed, newest first. Private ones only to the owner's people. `q` matches titles.         |
| `GET …/projectsV2/{number}`                                                                      | A project.                                                                                                                |
| `GET`, `POST …/projectsV2/{number}/fields`                                                       | Its fields; add a text, number, date, single select or iteration field.                                                   |
| `GET …/projectsV2/{number}/fields/{field_id}`                                                    | A field.                                                                                                                  |
| `GET`, `POST …/projectsV2/{number}/items`                                                        | A page of its items (`fields`, `per_page`, `after`, `q=is:archived` for the archived ones); add an issue or pull request. |
| `GET`, `PATCH`, `DELETE …/projectsV2/{number}/items/{item_id}`                                   | An item; set its field values; remove it.                                                                                 |
| `POST /orgs/{org}/projectsV2/{number}/drafts`, `POST /user/{user_id}/projectsV2/{number}/drafts` | Add a draft.                                                                                                              |
| `POST /orgs/{org}/projectsV2/{number}/views`, `POST /users/{user_id}/projectsV2/{number}/views`  | Add a table, board or roadmap view.                                                                                       |
| `GET …/projectsV2/{number}/views/{view_number}/items`                                            | A page of a view's items, its filter applied, in its order.                                                               |
| `GET …/projectsV2/{number}/views`, `GET`, `PATCH`, `DELETE …/views/{view_number}`                | githost's: its views in order; a view; change one (POST's body, each key optional); delete one.                           |

Where githost differs:

- **Adding an item** takes the issue's or pull request's `id`, as on GitHub, or `owner`, `repo` and `number`.
- **`q` on items** isn't served yet; a view's items are filtered by its filter. Pages go forward with
  `after`; `before` isn't served.
- **A view's filter** takes what a person types on GitHub:
  - free text, matched in the title;
  - `-` to negate, `a,b` for either, and quotes;
  - `is:open|closed|merged|draft|issue|pr`;
  - `assignee:`, `author:` and `reviewers:`, with `@me`;
  - `label:`, `repo:`, `milestone:`, `type:` and `parent-issue:`;
  - `updated:` and `created:` with `>`, `<`, `>=`, `<=`, `a..b` and `@today` (`@today-7d`);
  - `has:` and `no:` on any field;
  - a field by its name: an option, an iteration (`@current`, `@next`, `@previous`), a text, a number
    or a date.

  A part it can't read is left out, and the rest still applies, as on GitHub. githost's web shows
  which part.

- **Linked pull requests** are those in the issue's own repository that mention it, as the issue's page
  lists them: at most 20, the latest first. One in another repository is left out, because the Project's
  readers may not read it. **Reviewers** are the people asked, and those whose latest review approves or
  asks for changes. Teams asked aren't listed.

- **Creating, changing and deleting projects** is GraphQL's, as on GitHub (below).
- **A view** answers with githost's own settings beside GitHub's shape: `slice_by`, `field_sums`,
  `roadmap` (its start and target fields, zoom and markers) and `columns` (a board's column limits and
  hidden columns). GitHub keeps these too, but its API shows none. `POST …/views` takes them as a view
  answers them, so a view read is a view that can be made again.
- **GitHub's REST makes views but doesn't list, change or delete them**, so githost adds those under
  the same path. `PATCH …/views/{view_number}` takes POST's body with each key optional, as
  `updateProjectV2View` does: `slice_by: null` clears the slice, `filter: ""` clears the filter, and
  `after` moves the view after another (its number), or first for `null`.
- **Every project starts with "View 1"**, a table of Title, Assignees and Status, as on GitHub. A new
  board's columns are Status unless the request names a single select or iteration field. A project
  keeps at least one view.

## GraphQL

`gh project` works unchanged: create, copy, list, view, close, delete, mark-template, field-list, field-create,
field-delete, item-add, item-create, item-edit, item-list, item-archive, item-delete, link and unlink.
`POST /api/graphql` answers GitHub's `ProjectV2` and its parts:

- `user(login)`, `organization(login)` and `viewer` each have `projectV2(number)` and `projectsV2`.
  So does `repository` (its linked projects). `projectsV2` lists open and closed projects together,
  in `orderBy`'s order (`NUMBER`, `TITLE`, `CREATED_AT` or `UPDATED_AT`), newest number first by
  default. `node(id)` takes a project's id or one of its parts'.
  A repository's list shows a private project linked there to the project's owner's people, and,
  when another account owns it, only to that account itself. Where githost differs: on GitHub, that
  other organization's members see it there too.
  `resource(url)` takes an issue's or a pull request's URL.
- `ProjectV2` has `fields`, `field(name)`, `items`, `views` and `view(number)`. A view has its
  `layout`, `filter`, `fields` (the visible ones), `groupByFields`, `verticalGroupByFields`,
  `sortByFields` and `configuration`, and githost's `sliceByField`, `fieldSums`, `roadmap` and
  `columns`.
- An item has its `content` (`Issue`, `PullRequest` or `DraftIssue`), `fieldValues` and
  `fieldValueByName`.
- `workflows` and `workflow(number)` are GitHub's built-in workflows, each with its `name` and whether
  it's `enabled`. Their `createdAt` is the project's, since every project has them from the start.
- The mutations are `createProjectV2`, `copyProjectV2`, `updateProjectV2` and `deleteProjectV2`;
  `markProjectV2AsTemplate` and `unmarkProjectV2AsTemplate` (an organization's project only);
  `convertProjectV2DraftIssueItemToIssue`; `createProjectV2Field`,
  `updateProjectV2Field` and `deleteProjectV2Field`; `addProjectV2ItemById`, `addProjectV2DraftIssue`
  and `updateProjectV2DraftIssue`; `updateProjectV2ItemFieldValue`, `clearProjectV2ItemFieldValue` and
  `updateProjectV2ItemPosition`; `archiveProjectV2Item`, `unarchiveProjectV2Item` and
  `deleteProjectV2Item`; `createProjectV2View`, `updateProjectV2View` and `deleteProjectV2View`;
  and `linkProjectV2ToRepository` and `unlinkProjectV2FromRepository`.
- A view is saved whole. GitHub's `ProjectV2ViewConfigurationInput` takes only `visibleFieldIds`, and
  githost's takes the rest of what a view keeps, under the names a view reads them by:
  `groupByFieldIds`, `verticalGroupByFieldIds`, `sortByFields` (`[{fieldId, direction}]`), and
  githost's `sliceByFieldId` (`null` clears it), `fieldSums` (`{fieldIds, count}`), `roadmap`
  (`{startFieldId, targetFieldId, zoom, markers}`) and `columns` (`{limits, hidden}`). Anything left
  out stays as it was. `createProjectV2View` takes the same, so a duplicate is one call.
- `updateProjectV2ViewPosition(projectId, viewId, afterId)` is githost's. It moves a view among the
  tabs as GitHub's `updateProjectV2ItemPosition` moves an item, first when `afterId` is null.

What a request costs doesn't grow with the projects, items or fields it reads:

- A list of projects is one directory read. Each row carries what a list shows, including its items'
  and fields' `totalCount`, so `gh project list` opens no project.
- A project by number is one directory read and one call to the project. That call returns its
  fields too.
- A page of items is one more call. Each item's issue or pull request is answered from the facts the
  item keeps: title, state, people, labels, milestone, repository.
- Asking for `body` on a page's issues and pull requests is one call more for the whole page. The
  project reads them from their repositories, at most 20 of them, so a page whose items come from
  more ends early and the next page goes on.
- A project's views are one call, every view with the project's fields. `views` and `view(number)`
  share it.
- A field that needs more of a project (its fields, its views, a page of its items) isn't served on
  every project of a list. Ask for one project at a time, as gh does.

Where githost differs:

- `items(query:)` isn't served yet: filtering comes with views.
- Multi-select fields, team links and a draft's assignees aren't served yet.
- An iteration field's full history of completed iterations isn't listed yet: `completedIterations`
  shows the last 3, plus any that an item names.
- A project with more than 10,000 open items can't yet filter, sort by a field, group, sum or chart.
  Those answer 422, saying how many open items it has. Views in the project's own order still work
  at any size, and auto-archive stands paused, saying so on the project's Workflows page. They work
  from a copy of the open items kept in memory, which is too large past that. The stored index that
  would serve them isn't built yet.
- An issue's or pull request's `projectItems` (what `gh issue view` and `gh pr view` show) comes from
  its repository, which keeps the projects it's in and each item's Status. So it answers each item's
  `id`, its `project` (as a list shows one) and `fieldValueByName(name: "Status")`. The rest of an item
  there, such as its other values or `content`, is its project's, so ask the project for it. A
  private project shows there to its owner, and to the repository owner's people when the repository
  owner owns it. Where githost differs: on GitHub, a member of a third organization also sees that
  organization's private project there. Here it shows only to the organization itself, because
  asking every owner would grow with the number of projects. A renamed Status option shows its new
  name at the item's next change.

## Who may

- A person owns their projects; so do their agents.
- An organization's owners administer its projects, and its members write to them (the project's base
  role, write by default).
- An organization's agents stand by their grant's `organization_projects`, as GitHub's fine-grained
  tokens do:
  - `write` makes the organization's projects, which the organization owns and which record the agent
    as their creator. It also writes to them as a member does.
  - `read` reads them, and writes nothing.
  - Without it, an agent the organization owns still reads them, as its members do. A person's agent
    working inside the organization doesn't.
    An agent's own account owns no projects.
- A project's admins share it with people and agents by GraphQL `updateProjectV2Collaborators`
  (`READER`, `WRITER`, `ADMIN`, or `NONE` to take it away), at most 100 collaborators. A collaborator's
  role applies wherever it's higher than what they'd have otherwise, up to what the caller's grant and
  token allow (below). Teams can't be collaborators yet, and the payload's `collaborators` answers them
  all on one page.
- A person on a fine-grained token stands by its `organization_projects`, as on GitHub. `write` keeps
  their standing, `read` reads (an owner every project, a member where the base role reads), and without it they stand outside an organization's projects. GitHub
  has no user permission for Projects, so a fine-grained token doesn't reach a person's own projects
  (a public one still reads). A session or a classic token isn't limited. The same permission caps
  what a collaborator's role gives an agent or a person on a token.
- Anyone reads a public project.
- Adding an issue also takes reading it: its repository decides.
- An item whose repository the caller doesn't read is GitHub's `REDACTED` item: no content, with the
  project's own field values. For now, an item from a repository the project's owner doesn't own is
  always redacted.
- A fine-grained token can't change a project over REST yet, as for every account- or
  organization-level write.

## A folder's project

githost's own, beside GitHub's shape: a project can be the board of a folder in a repository (`gh issue
create --project hooks` files into it once the cutover moves folder boards onto projects). Its admin
links it, and so must be able to write that folder of that repository. GitHub has no such field, so the
link is set by githost's web and its import, not over GitHub's API. Nothing is kept on the issue.

**The path rule.** A credential limited to some paths (an agent's grant, a fine-grained token's
paths) writes an issue only where its paths cover the folder of every folder's project the issue is
an item of. That covers opening, editing, commenting and closing. It adds an item to a folder's
project, or removes one, only within that folder, so a move between folders is judged at both ends.
An issue in no folder's project is judged as GitHub judges it.

The rule reaches the rest of a folder's project too:

- Its items' own writes (a field's value, Status, a position, a draft) are judged on its folder. A
  person with no role in the folder's repository isn't narrowed by that repository's paths there.
- Relinking it to another folder, unlinking it, or deleting the project lifts the old folder's rule.
  Each is judged on the folder it leaves, as well as on the one it takes.
- "Closes #n" in a commit on the default branch closes such an issue only when the paths of the
  person who moved the branch cover its folders. Those are their grant's paths now, and the paths of
  the token they pushed with. When they don't cover the folders, or can't be known (a merge made
  elsewhere, or a branch moved by queued work), the issue stays open. Its timeline then says which
  commit named it and why it wasn't closed (`held_open` on the `referenced` event, githost's own).

## Items follow their issues

Each item keeps a copy of its issue's title, state, labels, assignees, milestone, type and
sub-issue summary, so a project is read in one call however many repositories it draws from. It keeps
no copy of the issue's text. Where REST, GraphQL or the item's panel shows a body, it's read from the
issue then, as the reader: it's what the issue says now, and only for someone who can read the issue.
A draft's text is the project's own.

- When an issue or pull request changes, its repository tells each project it's an item of, through
  the repository's own queue. A project's copy is normally current within a second of the change.
  While a project can't be reached, the repository retries for about two minutes.
- What changes elsewhere, and not on the issue, reaches an item at the issue's next change: a label's
  color, a milestone's title, a person's login.
- GitHub's two default workflows run on those changes ("When your project initializes, two workflows
  are enabled by default"): an issue closed, or a pull request merged, sets the item's Status to Done,
  when the Status field has a Done option. It only runs when the item moves from open, so a Status
  someone set on a closed item stays. A new item has no Status, as on GitHub. The other workflows,
  and turning these off, aren't served yet.
