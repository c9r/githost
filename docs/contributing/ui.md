---
title: UI conventions
description: "For anyone building a page in apps/web: page structure, tokens, components, voice, accessibility and the subrequest budget."
order: 3
---

# UI conventions

For anyone building a page in `apps/web` (Astro 7.4, server-rendered; React islands only where
state changes live). The live library is **`/-/ui`** (sign in, then open it): every component on
main in every variant and state, each shown in light and dark side by side. This file says what
each one is for and how to use it.

## Page structure

Every page renders inside `layouts/Layout.astro`:

```
app header      brand · sections · search · + · notifications · avatar   (components/AppHeader)
<main>
  repo header   owner / name · Private · your role · tabs                 (only with `repo`)
  .page         breadcrumbs → page header → content
footer
```

```astro
<Layout title="Repositories" section="repos">…</Layout>
<Layout title={`Activity · ${name}`} repo={{ name, tab: "code", code: "activity" }}>…</Layout>
<Layout title="Agents" crumbs={[{ label: "Agents", href: agentsPath() }, { label: name }]}>…</Layout>
```

| prop      | meaning                                                                                                                                 |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `title`   | document title; " · githost" is appended                                                                                                |
| `section` | the global section to highlight: `home`, `repos`, `agents`, `activity` (`pulls` and `reviews`, the cross-repository lists, mark `home`) |
| `crumbs`  | breadcrumbs above the page header (pages outside a repository)                                                                          |
| `repo`    | renders the repository header: `{ name, tab, code?, detail?, openPulls?, primary? }` (see "Repository pages")                           |
| `narrow`  | a narrow centered column (sign-in, errors)                                                                                              |

Then, in the page:

1. **One `h1`**, through `PageHeader` (title, optional `status` slot, `actions` slot, one line of
   `description`). The visual levels follow the heading levels: h1 24px, h2 20px, h3 16px.
2. Sections are `<section aria-labelledby>` with an `h2`. Use `.stack` / `.stack-lg` for vertical
   rhythm, `.cols` for main column + 18.5rem sidebar (one column below 1012px).
3. Every view has a URL. Filters, tabs and confirmations are links (`?state=`, `?confirm=`), not
   client state.

**Where feature pages go:** `apps/web/src/pages/<area>/`, e.g. `pages/notifications/`,
`pages/settings/`, `pages/search/`. Repository pages go under `pages/[owner]/[repo]/<area>/` (see
URLs for the move to `/<owner>/<repo>`). Page-only styles go in the page's `<style>` and use tokens;
anything a second page needs becomes a component.

**Naming a tab or nav item.** A tab or nav item is named for the whole of what it holds, nothing
broader, and its name differs from its parent's and its siblings'. No name stands for two levels:
"Code" holds files, branches, tags, releases, commits, compare and Activity, and "Files" is one
view inside it. Check every strip you touch against this.

**Home and the global sections.** Home (`/`) has no nav item: the brand links to it, named
"githost, Home" and marked current there, as GitHub's mark is. Wide (≥ 1012px) the three sections,
Repositories, Agents and Activity, sit beside the brand; narrower, they move into the ☰ drawer, and
the current one (or Home) is named beside the brand. They come from `HOME` and `SECTIONS` in
`lib/nav.ts`. There is no "Pull requests" section: the words appeared at two levels and said
nothing about where you were, so now they mean only a repository's tab. Every pull request across
your repositories is still `/pulls`, reached from Home's "All pull requests", and it marks Home as
current.

**A repository's tabs.** Overview · Code · Issues · Pull requests · Projects · Actions · Settings,
from `REPO_TABS`. Every repository has every tab: none appears because of what its files hold, and
each page shows what's there, with a blank slate that says how it starts when nothing is.

- `/<owner>/<repo>`: the Overview. It rolls up the repository's own parts, the most important of
  each: description and README, getting started (empty: the way to a first push, `RepoStart`;
  otherwise a quiet Clone in About), access, recent ref updates and pull requests, and, where the
  files hold them, the issues assigned to you, the status, projects, latest changes and notes. `?ref=` answers 301
  to `/tree?ref=`.
- `/<owner>/<repo>/tree`: Code's front page, README and all (`CodeHome`).
- `/projects`: every project's issues as a board (`?view=list` for the list), the project chosen
  in the picker at the top (`ProjectsPage`, `lib/board-page.ts`). Swimlanes, grouping, sorting and
  filters are in the URL too.
- `/projects/<path>`: a project's board, the same page at its scope. `/projects/<path>/overview` is
  its status, plan, sub-projects and latest changes; the root's is the Overview.
- `/issues/<path>.md`: an issue file, beside `/issues/<n>` for a database issue. `<path>` leaves out the root's `issues/` folder (`@githost/lib/record-page`); a root file's address is one segment, which `[n].astro` hands to the file's page.
- `/record`, `/record/<path>`, `/board` and `/board/<path>` answer 301 to where they are now.

`/projects/<path>/overview` is always an overview, and `/projects/<path>/board` (the older board
address) answers 301 to `/projects/<path>`. So a project folder named `board` or `overview` has its
board one step down, at `/projects/<its path>/board`: `boardPath` adds it and `projectRoute` reads
it back. Every other URL mirrors its folder, `projects/` twice included
(`/projects/projects/maps`), so an address is predictable from the path.

**Header menus.** The create menu (`createMenu()`) and avatar menu (`avatarMenu()`) in
`lib/nav.ts` are registries: an entry has `enabled`, and is shown only when its page exists.
The notifications dot reads `Astro.locals.unread`, which middleware sets from
`GET /api/v3/notifications/count` (missing or failing means no dot).

## Repository pages and tabs

Pass `repo` to Layout:

| field                 | meaning                                                                                                                                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | the repository's full name (`name` today, `owner/name` with namespaces)                                                                                                                                    |
| `tab`                 | `code`, `issues`, `pulls`, `actions` or `settings`                                                                                                                                                         |
| `code`                | on the Code tab, the view: `overview`, `files`, `branches`, `commits`, `log` (renders the Code sub-navigation from `CODE_VIEWS` in nav.ts; a view with `enabled: false` isn't shown until its page exists) |
| `detail`, `openPulls` | pass them if the page already loaded them: the header then makes no API call (otherwise it makes two)                                                                                                      |
| `primary`             | the repository name is the page's h1 (the Code front page only)                                                                                                                                            |

**Adding a repository tab** (collab: Issues; ci: Actions). Tabs are `REPO_TABS` in
`apps/web/src/lib/nav.ts`:

```ts
{ key: "issues", label: "Issues", icon: "issue-opened", href: repoIssuesPath, count: (c) => c.openIssues, enabled: false },
```

1. Build the page (`pages/[owner]/[repo]/issues/…`), rendering `<Layout repo={{ name, tab: "issues" }}>`.
2. In the same landing, set `enabled: true` (or a function of `{ name, role, openPulls, openIssues }`).
   A tab whose page doesn't exist must stay disabled: nothing in the shell may lead to a 404.
3. For a count, add the field to `RepoTabContext` and pass it from the page (or teach RepoHeader to
   load it in a single bounded call).
4. Add the page to `scripts/ui-shots.ts` and to the page list in `tests/web/run.ts` (axe).

## Tabs, states, filters and views

Four controls look different because they do different things, and people arrive knowing them from
GitHub (design-director and design-head, 2026-12-13, from the owner's note):

- **Tabs move between pages** (UnderlineNav): the repository's tabs, the Code tab's views (Files,
  Branches, Tags, ...), a profile's sections, a pull request's. The current tab is underlined, flush
  on the divider under the strip, because a tab is a place: the line says "you are here, and the
  page below is it". A strip that doesn't fit scrolls; the side with more fades under a chevron
  button, so a tab cut by the edge never reads as the end.
- **A list's state is a choice within the list** (ListState): Open 12 / Closed 40 / All on issues,
  pull requests and runs, and whose agents on Agents. It sits in the list's own head, inside its
  box, because it belongs to the list. The chosen state is on a quiet neutral pill in ink, weight
  500; the others are muted words; counts stay. No underline, which would make it a tab, and no
  bordered group, which would make it a view switch.
- **Filters narrow the list** (Menu with a caret, `summaryClass="btn btn-sm"`): author, label,
  assignee, branch, status. They sit in the same head, each a button that opens a menu. A set filter
  shows its value on its button ("Label: bug"), and the list offers "Clear filters" while any is set.
- **A segmented control switches between views of one thing** (SubNav): a file's Code or Blame,
  Unified or Split, Preview or Source. It is never a filter and never navigation between pages.

**Chips are never controls.** A Label or a ref chip names a value; something you press is a button,
a link or one of the four above.

## Permissions: `lib/can.ts`

UI controls show only what the viewer may do, and **pages never compare roles themselves**. Ask
the one helper:

```ts
import { viewerCan, viewerCanPushRef } from "../lib/can";
if (!viewerCan(repo, "settings:write")) return Astro.rewrite("/404");
{viewerCan(repo, "pulls:merge") && <Button …>Merge</Button>}
{viewerCanPushRef(repo, ref) && …}
```

`viewerCan(repo, action)` answers **repository-level** abilities. It reads `repo.permissions`
(`{admin, maintain, push, triage, pull}`, sent by `/api/repos/:repo` and `/api/v3/repos/:o/:r`)
and falls back to `repo.role` while a server doesn't send them. Actions and the permission each
needs are the `NEEDS` map in `can.ts`; add an action there rather than testing a role in a page.
`viewerCanPushRef` uses the ref's `viewerCanPush` (v3: `viewer_can_push`) and falls back to
`contents:write` on an unprotected ref.

**Per-object abilities stay with the API.** Whether the viewer may edit, close, reopen or merge
one particular issue or pull request (as its author, despite a failing check …) is the object's
own `viewer: { can_*, reasons }`, sent by collab on issues and PRs: render from that, and show
`reasons` when a control is withheld. Don't recompute it from `viewerCan`.

The server still decides: hiding a control is a courtesy, never the check.

## Profiles, organizations, settings

- **`layouts/ProfileLayout.astro`**: identity pages. Left column: who this is, on a sheet of its
  own: a 64px mark (square for agents and bots, round for users, a softer square for orgs), the
  name, "for ‹owner›" (an agent's provenance, as everywhere: not shown for the built-in
  `acceptance`), its kind, and a `facts` slot (a `dl.facts`); main
  column: UnderlineNav from `PROFILE_TABS` (Overview, Repositories, Activity: `?tab=`, built with
  `profileTabPath`). A user's `/<login>` and an agent's `/agents/<name>` use it. An empty feed is a Blankslate "No activity yet";
  an admin's or owner's Repositories tab says "All repositories".
- **One namespace, `/<login>`**: users, agents and organizations share it, as on GitHub. An
  organization or a user renders there; an agent's login redirects to `/agents/<name>`. So link
  any account by `orgPath(login)` when you don't know its kind: the repo header's owner and a
  bot's "Works with" do.
- **Organizations**: `/<org>` (its repositories the viewer can read), `/orgs/<org>/people` (Members) and
  `/orgs/<org>/teams` render on ProfileLayout with `orgTabs(org, member)`, fed by `lib/orgs.ts`
  (`/api/v3/orgs/:org`, its members, owners via `role=admin`, and teams). Membership is private:
  an outsider sees no Teams tab (and `/teams` is 404, as the API refuses them), and Members says
  "Members only". Members also see their own role and the base role. `/orgs` is "Your
  organizations" (`/api/me/orgs`), in the avatar menu. `FEATURES.orgs` in `nav.ts` turns all of
  this off: 404s and no links.
- **Accounts by login** (`lib/users.ts`): `loadAccount` reads `/api/v3/users/:login` (type User,
  Bot or Organization; a Bot's `agent_owner`) and `loadAccountRepos` its repositories, filtered
  to the viewer. Behind `FEATURES.users`. API ids in lists are provisional: key by login, never id.
- **`layouts/SettingsLayout.astro`**: a side nav plus content. Repository settings
  (`repoSettingsNav`: General, Access, Branches at `/<owner>/<repo>/settings[/access\|/branches]`,
  `repoSettingsPath(repo, section?)`) and your settings (`userSettingsNav`: Profile, Tokens, Agents). `/settings` redirects to Profile.
- **Your settings**: Profile edits your name and bio (`PATCH /api/v3/user`). Agents (`lib/agents.ts`)
  lists the agents you own; New agent (`?new=1`) creates one and goes to its tokens; Revoke… and
  Restore… go through Confirm (`level={2}` there: the page has no h2 above them). Revocation is
  sticky: a revoked agent's row says no token works and none can be made (the API answers 409)
  until you restore it, and a restore leaves its old tokens and sessions ended.
  Tokens (`lib/tokens.ts` on `/api/v3/user/tokens`) lists, generates and revokes fine-grained
  tokens: `?new=1` is the form (name, expiry, all or listed repositories, a read/write select per
  permission); the new secret appears once, in the POST's response, in a CloneUrl inside a success
  Flash, never in a URL; Revoke goes through Confirm (`?confirm=revoke&id=`). `?for=<agent>` does
  the same for an agent you own (`/api/v3/users/:agent/tokens`); the API's refusal is a 404. `<SettingsLayout title repo={{ name, detail }}
  current="access">`. On phones the side nav becomes a scrolling row above the content.
- **New repository** (`/new`, `newRepoPath(owner?)`, the "+" menu's first entry): owner (you,
  or an organization you own, from `/api/v3/user/orgs`), name, private or public; `createRepo`
  in `lib/users.ts` posts to `/user/repos` or `/orgs/:org/repos`, then 303 to the repository.
  The API's 422 (a taken or invalid name) and 403 become a Flash on the form, with what was typed
  kept. Hidden from the administrator token, which owns nothing. No description field: the API
  takes none yet.
- **Access** (`lib/access.ts`, the only place that knows the collaborator and team shapes):
  direct collaborators from `/api/v3/repos/:o/:r/collaborators`, with Who (agents marked), the
  role (GitHub's five: Read, Triage, Write, Maintain, Admin) and "limited to <patterns>" from
  `ref_patterns`, the agent scoping. Repository admins (`viewerCan(repo, "members:admin")`) get
  "Add users or agents" (`?add=1`: login, role, ref patterns), Change… (`?edit=<login>`) and
  Remove… (Confirm, `?confirm=remove&login=`); maintainers see it read-only. Teams granted the
  repository are listed; an owner of the repository's org adds and removes them.
- **Members** (`/<owner>/<repo>/people`, `peoplePath(repo, after?, role?)`; `lib/people.ts`): everyone who
  holds a role on the repository, from every source (the Tenant's `GET /reach/people/by-role`, one
  call however many there are), on one sheet with a group a role, in GitHub's order: Admin,
  Maintain, Write, Triage, Read (an empty group isn't drawn), and within a group people before
  agents, each by login, so whoever holds the most power is the first thing a reader sees. Each
  group shows its first 20 and a "Show more Admin" that pages that group alone
  (`?role=admin&after=…`, 100 at a time, with "Everyone" back to the whole sheet). Under each name, where its
  role comes from ("via team geo", "as an owner of acme", "added directly, limited to agents/**")
  and the next source if any, its role spelled as the headings ("also Read as a member of acme").
  An organization's agent holds its grant's role; where the role it was added with would give it
  more, the row names both and which won ("added directly, limited to Read by its grant"), and a
  team of its with a higher role is named as not reaching it ("team geo's Write doesn't reach an
  organization's agents"). A person's agent who is a member does get its teams' roles, so the line
  says whose agents it means. A reader outside the owning org gets a trimmed list (`trimmed` in the
  answer): no counts, and a line in the sheet's foot. Anyone who reads the repository sees it. No
  tab: the code page's "Access" box (the repository's own grants, "Added directly to <repo>:") links
  it as "Everyone with access". Group counts only when every group is whole on the page.
- **Organization settings** (`/orgs/<org>/settings`, `orgSettingsPath(org, q?)`; the org's
  Settings tab, shown by `orgTabs(org, viewerRole)` to owners only; anyone else gets a 404): the
  base role (PATCH `default_repository_permission`); Members: add a user or agent as member or
  owner, Make owner / Make member, Remove… through Confirm; teams: create, and `?team=<slug>` opens
  one team: add or remove members (Confirm), grant it a repository of the org with a role, delete
  it (Confirm). A repository's Access lists its teams and removes a grant. The writes are in
  `lib/orgs.ts`; the API's refusals become Flashes. Fixed cost: the org, its members (two
  calls), its teams, and the open team's members.
- **Visibility** (General's Danger zone): "Change visibility…" → Confirm → `PATCH {visibility}`.
  Not offered for acceptance repositories, which stay private. Name, description and default
  branch: General's About form (admins; `PATCH {description, default_branch}`, the branch must
  exist). The name is read-only until the API supports a rename.
- **Danger zone** (General): an `h2` "Danger zone" above a `<Box flush danger>` of rows (what, why, an
  `outline-danger` button), shown only when `viewerCan(repo, "administration:write")`. The button
  links to `?confirm=delete`; the Confirm puts a "type owner/name" input in its `fields` slot and
  the page checks it. The API's answers become Flashes: 503 (events not yet delivered) says
  nothing was deleted and to try again in a minute; 422 (acceptance repositories) says they
  can't be deleted, and the page says so before anyone tries.

## URLs

Build every link with the helpers in `apps/web/src/lib/format.ts`; never write a path by hand.

**Repositories live at GitHub's `/<owner>/<repo>`** (`pages/[owner]/[repo]/…`). A page gets its
repository from `repoParam(Astro.params)`: the API's handle, which is the bare `<name>` for
acceptance's repositories and `owner/name` for everyone else's. `repoPath(handle)` goes the
other way. The old `/r/<name>/…` answers 301 to `/acceptance/<name>/…`, keeping path and query
(308 for a POST, so an old form still lands).

**The root is shared**: `/<login>` (users, agents, orgs) and `/<owner>/<repo>` sit beside the
UI's own top-level pages, and static routes win. So every top-level page is a reserved login:
`TOP_LEVEL` in `lib/nav.ts` lists them, `apps/web/test/routes.test.ts` checks each is a page
and is in auth's `RESERVED` (`apps/auth/src/account/names.ts`). A new top-level page
goes in `TOP_LEVEL`, and auth's owner adds it to `RESERVED`. One known shadow: an acceptance
repository named `repos` loses `/acceptance/repos/<x>/log` to the acceptance log endpoint.

**Every `html_url` the API gives opens a page.** GitHub's shapes that have no page of their own
redirect: `…/actions/runs/<run>/job/<id>` → the job page, `…/actions/workflows/<file>` → Actions
filtered to it, `…/runs/<id>` (a check run that isn't a job) → its commit. tests/web follows a
sample (repo, pull, issue, commit, run, job, workflow).

| helper                                                               | today                                                                                                                        | GitHub's                                                                     |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `dashboardPath()`                                                    | `/`                                                                                                                          | `/`                                                                          |
| `repoPath(repo)`                                                     | `/<owner>/<repo>`                                                                                                            | same                                                                         |
| `treePath(repo, ref, path)`                                          | `/<owner>/<repo>/tree?ref=&path=`                                                                                            | `/<owner>/<repo>/tree/<ref>/<path>`                                          |
| `blobPath(repo, ref, path)`                                          | `/<owner>/<repo>/blob?ref=&path=`                                                                                            | `/<owner>/<repo>/blob/<ref>/<path>`                                          |
| `commitsPath(repo, {ref, after})`                                    | `/<owner>/<repo>/commits?ref=`                                                                                               | `/<owner>/<repo>/commits/<ref>`                                              |
| `commitPath(repo, sha)`                                              | `/<owner>/<repo>/commit/<sha>`                                                                                               | same                                                                         |
| `repoActivityPath(repo, ref, q?)`                                    | `/<owner>/<repo>/activity`                                                                                                   | same                                                                         |
| `repoPullsPath(repo, state?)`                                        | `/<owner>/<repo>/pulls`                                                                                                      | same                                                                         |
| `pullPath(repo, n)` (= `reviewPath`)                                 | `/<owner>/<repo>/pull/<n>`                                                                                                   | same                                                                         |
| `repoIssuesPath`, `issuePath`                                        | `/<owner>/<repo>/issues[/<n>]`                                                                                               | same                                                                         |
| `repoActionsPath`, `runPath`, `jobPath`                              | `/<owner>/<repo>/actions`, `…/actions/runs/<id>`, `…/actions/jobs/<id>`                                                      | job: `…/actions/runs/<run>/job/<id>` (redirects here)                        |
| `peoplePath(repo, after?)`                                           | `/<owner>/<repo>/people[?after=]`                                                                                            | GitHub has none (its collaborators list is in settings, for admins)          |
| `repoSettingsPath(repo, section?)`                                   | `/<owner>/<repo>/settings[/access\|/branches]`                                                                               | same                                                                         |
| `profilePath(login)`, `agentPath(login)`, `accountPath(login, kind)` | `/<login>` (a user; `/agents/<login>` answers 301 here), `/agents/<login>` (an agent), whichever the kind says               | `/<login>` (users, bots, orgs)                                               |
| `orgPath`, `teamPath`, `orgPeoplePath`, `yourOrgsPath`               | `/<org>` (also a user's profile; an agent's login redirects to its page), `/orgs/<org>/teams`, `/orgs/<org>/people`, `/orgs` | same (GitHub: `/settings/organizations` for the last)                        |
| `orgSettingsPath(org, q?)`                                           | `/orgs/<org>/settings[?team=]`                                                                                               | `/organizations/<org>/settings`                                              |
| `settingsPath(section?)`                                             | —                                                                                                                            | `/settings[/profile\|tokens\|agents\|runners]`                               |
| `runnersPath(org?, id?)`                                             | `/settings/runners[/<id>]`, `/orgs/<org>/settings/runners[/<id>]`                                                            | `/settings/actions/runners`, `/organizations/<org>/settings/actions/runners` |
| `sessionsPath(login, q?)`, `sessionPath(login, id)`                  | `/agents/<login>?tab=sessions`, `/agents/<login>/sessions/<id>` (an agent's sessions on a runner; the run page)              | —                                                                            |
| `newRepoPath(owner?)`                                                | `/new[?owner=]`                                                                                                              | same                                                                         |
| `notificationsPath()`                                                | `/notifications`                                                                                                             | same                                                                         |
| `searchPath(q?, type?)`                                              | `/search?q=`                                                                                                                 | same                                                                         |
| `reposPath()`, `pullsPath()`, `agentsPath()`, `activityPath()`       | `/repos`, `/pulls`, `/agents`, `/activity`                                                                                   | dashboard lists                                                              |

## Tokens (`styles/tokens.css`)

Every color, size and depth comes from a token; component and page CSS don't write raw values.
Colors are `light-dark()` pairs, so one declaration covers both themes and dark is never a second
stylesheet that drifts. The system below was composed on the pull request page; other pages inherit it and are composed
page by page.

**Ground and planes.** The page is not white. It is a neutral warm sand (`--bg-page`), and what you
read and act on sits on lighter sheets above it (`--bg-canvas`, a warm hairline `--border-default`
and `--shadow-card`, a soft two-step warm lift). Above the page, two bands: the app header
(`--bg-chrome`, the deepest) and the repository band (`--bg-header`). Code sinks below the sheet
(`--bg-inset`). Dark keeps the same order in a moonlit blue-grey (OKLCH hue 265, chroma 0.014),
the planes stepping lighter toward the viewer (`#080a10` chrome, `#0c0f16` band, `#10131a` page,
`#1a1e24` sheets), while text stays faintly warm (`#ebe8e3`). So a page reads as
ground, then the things on it; a page that puts content straight on the ground (no sheet) reads as
unfinished, and is a thing to compose in the rollout.

| token                                                        | is                                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `--bg-page`                                                  | the ground under everything (`html`)                                     |
| `--bg-canvas`                                                | sheets: cards, Boxes, the conversation, forms, inputs, secondary buttons |
| `--bg-subtle`                                                | a sheet's head or a quieter region in it (box headers)                   |
| `--bg-inset`                                                 | below the sheet: code, diffs' gutters                                    |
| `--bg-overlay`                                               | menus and popovers (with `--shadow-overlay`)                             |
| `--bg-chrome`, `--bg-header`                                 | the app header; the repository band                                      |
| `--bg-hover`, `--bg-active`, `--bg-selected`, `--bg-neutral` | hover; pressed; selected; a neutral filled chip                          |

**Ink.** Text is warm ink, never pure black or white: `--fg-default`; `--fg-muted` for meta (never for
what someone wrote); `--fg-subtle` for placeholders and the quietest controls. Each is ≥ 4.5:1 on
canvas, subtle and overlay in both themes. `--fg-on-emphasis` on solid state fills, `--fg-on-primary`
on the primary.

**Color has jobs, one each.** The less color carries, the more it says when it appears.

| role          | means                                                                                      | tokens                                                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| accent (clay) | links in what people wrote, the current tab, focus                                         | `--fg-accent`, `--bg-accent-subtle`, `--bg-accent-emphasis`, `--border-current`, `--focus-color`                                                                    |
| primary       | the one action a view is for                                                               | `--bg-primary` (warm ink in light, clay in dark), `-hover`, `-active`, `--fg-on-primary`                                                                            |
| open          | an open pull request or issue (green, as on GitHub)                                        | `--fg-open`, `--bg-open-emphasis`                                                                                                                                   |
| success       | approved, passing, clean; the Merge button                                                 | `--fg-success`, `--bg-success-subtle`, `--bg-success-emphasis`                                                                                                      |
| danger        | rejected, conflict, failing, destructive                                                   | `--fg-danger`, `--bg-danger-subtle`, `--bg-danger-emphasis`, `--border-danger` (in dark, the danger color at border strength; the button inside keeps the full red) |
| done          | merged, completed: purple, as merged is on GitHub, but a warm plum that sits with the sand | `--fg-done`, `--bg-done-subtle`, `--bg-done-emphasis`                                                                                                               |
| attention     | waiting, pending, unknown                                                                  | `--fg-attention`, `--bg-attention-subtle`, `--bg-attention-emphasis` (a solid tile, white at 4.5:1)                                                                 |
| neutral       | draft, not planned, cancelled, skipped, dismissed                                          | `--bg-neutral`, `--fg-muted`                                                                                                                                        |

Clay is the accent and stays rare, so that it means something. Links inside prose (what people
and agents wrote: comment bodies, READMEs, "Fixes #6") are clay and underlined; that is where a
reader needs to see a link in a sentence. A title or name that stands as an item of a list, table,
feed or sidebar (pull request, issue and run titles, file and repository names, a feed's counts and
"latest:" targets) is ink, and turns clay with its underline on hover and focus (base.css, the
`:where(nav, table, .list, …) a` rule; a component that colors its own links still wins). Sidebar
facts, Reply and Edit are ink or muted. The current tab's underline and the brand are the other
clay. **Selected is quiet:** a selected segment or side-nav item (the Code views, Open/Closed,
settings) is the neutral `--bg-selected` fill with ink text at medium weight, never a solid clay
block. A flash focused after a post rings in its own state's color. The
primary is ink in light because a colored primary would also read as a state; in dark it is clay
because a paper-white button glared. Green is only for open and good states, and Merge is the only
green button. Provenance (push, review, merge), roles and kinds are not statuses: neutral `Label`s.

**Identity is not status.** A user or an agent is its critter: a creature from brand's colony
kit, generated from its name (`lib/critters`, the kit's `colony.ts` vendored unchanged), so it is the
same on every page and unlike its neighbors. Its tile is round for a user and a slab for an agent,
on a ground that is a 4% wash of our own ink over whatever surface it sits on (`--critter-ground`),
so it is a hair darker than its context by day and a hair lighter by night, never a tile of its own,
and the shape is there without color. By night the kit's tile glow is left out (`glow: false`):
on the night ground it read as a lit box, and the weight is the creature's. Day and night creatures are each drawn for their own light, and CSS shows the page's. The
light inside a creature is its own, and no state color is used, so a mark never reads as "passing" or
"blocked". Inline, both moods together are about 2 KB per mark, and gzip folds repeats. The pure
generator adds no subrequests. An organization keeps its letter on a soft square in one of eight
muted hues (`identityHue` in `lib/format.ts`). `--mark-agent|human|org` remain for flat uses.

**Type.** Red Hat Text for the UI and JetBrains Mono for code, hashes, refs and paths, self-hosted
as static cuts only (Red Hat Text 400/500/600, JetBrains 400/500, latin woff2, imported in
`Layout.astro`). Red Hat Text was chosen over fourteen others set on the PR page: the lightest and evenest Regular on a whole page, with the
least bloom in dark. `font-synthesis: none` means a weight we don't ship falls back rather than
being faked, so `--fw-*` are 400/500/600. Ligatures are off in code. The scale is by role:
`--text-title` 30 (a PR's or issue's title, `--tracking-title`) · `--text-2xl` 32 (blankslate, sign-in)
· `--text-xl` 24 h1 · `--text-lg` 20 h2 and panel headlines · `--text-md` 16 section titles ·
`--text-body` 15 what users and agents wrote, at `--lh-body` 1.6 · `--text-sm` 14 UI, tables,
controls · `--text-meta` 13 meta and sidebar · `--text-xs` 12 counters and labels.

**Weight by role matters more than the face.** Semibold (600) is only for page and section heads:
a title, a panel's headline ("Review required"), "Review", a sheet's head, table column heads.
Medium (500) is for names (every user and agent: `.who a`, a feed's names, the sidebar's
participants), the current tab and section, row titles (pull requests, issues, runs in lists; the merge
panel's and Review's rows), "Next" and its sentence, labels and controls. Regular (400) is for
everything read. Bold everywhere was what made pages heavy; hierarchy comes from size and position.
A serif title was tried and dropped: most titles here are written by agents, and a serif reads as
"written by a person, to be read".

**Curvature.** A radius marks an object, and square marks the ground, carried
into the interface. Things you touch take
`--radius-control` (8px): buttons, inputs, selects, refs, code spans, kbd,
nav items; labels, state, counters and the agent tag are full pills. Things that hold take
`--radius-container` (12px): sheets and cards, boxes, the merge box,
menus and popovers, dialogs, code-block frames, flashes, the Review choices. The ground and the
parts of a whole stay square: full-bleed bars, rules, tab underlines, the rail, rows and cells inside
a container, the inner segments of a joined control. A container clips what lies flush inside it
(`overflow: clip` on boxes and lists), so first and last rows need no corner rules. A nested corner is
its container's less the inset, never more (`calc(var(--radius-container) - 1px)` for a box's head).
Don't emphasize one side of a box. A box that needs to stand out says why in words ("Recommended", "Unread") and, if that isn't enough, takes a uniform border all round; a heavier side on a rounded box changes width through the curve and pinches at the corners, and on any box it's a mark the reader has to decode. A section's color goes in its head, beside its heading: the count chip in the section's color, or a small icon in it; a passing highlight (a card just moved) is an even ring all round. Rules that are lines in their own right (a quote's rule, a timeline's rail, the current page in a nav) stay, square. Full round (`--radius-full`) only for a user's mark, a state pill and a disc. Identity marks (agents'
slabs, orgs' tiles) keep their drawn shapes. 8 and 12 are fixed, never scaled by size ("Warmth": 3 and 6 still read sharp). Focus rings
follow the element's radius (outline does). No `corner-shape: squircle` yet: it ships only in Chromium, and at 8 and 12px the
difference is slight; revisit with brand if radii grow further.
**Baselines (a guideline).** A line of text reads as one line when everything inline in it sits on
the text's baseline; a chip, an avatar's letter or a label lifted half a pixel breaks it into pieces.
So whatever has text of its own aligns from that text, not from its box's middle: refs and code
chips, a mark's letter (`.who > .mark` aligns by baseline; its own baseline is its letter's), labels
and state labels, counters (their figures on the baseline), kbd. Build such a box as `inline-flex`
with `align-items: baseline`, or `inline-block` with `vertical-align: baseline` and symmetric
padding; never `middle` or `center`. JetBrains Mono in Red Hat Text lands on the same baseline as is,
by baseline alignment: no `font-size-adjust` (the chip's x-height is the mono's, which is the point).
Icons have no text, so they're set as one glyph convention: an icon in a line centers on the
capitals' height, its middle at the middle of the cap height (`vertical-align: calc((1cap - 16px) / 2)`
inline, or `top: calc((16px - 1cap) / 2)` beside a baseline-aligned row). A feed entry keeps its
avatar in a gutter: line 1 is who did what, line 2 (when, and meta) hangs under the who.
**Safari:** WebKit puts the baseline of an inline-block (or -flex, -grid) whose overflow isn't
visible at its bottom edge, where Chrome doesn't, so a clipped chip sits right in Chrome and lifts in
Safari. A box that carries a baseline never clips: its ellipsis goes on an inner item (`.ref` >
`.ref-t`), and a separator is hidden with `clip-path`, not overflow. `tests/ui/inline-baseline.ts` flags
the pattern statically (the gate runs it); a rule whose baseline never shows says so with a `baseline:` comment.
**When something else is right:** a control or a figure on its own, not in running text (a button,
a large avatar beside a block, an empty state), aligns by its own geometry; whoever designs it decides
and writes why. The gate's baseline rule (below) catches regressions at 0.5px.

**Heads over sheets.** A sheet's content starts at `--sheet-inset` (20px, 16px on phones): its head
row, body, rows and foot. A head over a sheet (the SectionHead or h2, its description, its actions)
is inset by the same amount plus the sheet's 1px border (`--head-inset`), so words line up with
words, and the actions end where the sheet's content ends. The sheet isn't outdented: a phone has
no gutter for it. `components/section-head.css` applies it to any head followed by a sheet, and the
gate's inset rule (`insetRule` in `tests/ui/rule.ts`) checks it on every page at 0.5px: a head's
first content (a lead icon or mark, else its words) against the sheet's edge, border and inset. The
sheet may follow the head directly or open what follows it (a stack or grid of sheets, a day's head
and its list, an empty state, a diff, a log behind its status line); a table's caption is the head
over the table. A sheet's title stands above it, never as a bare heading in a band at its top: a
band holds a head row (tabs, filters, a file's name and actions).

Inside a sheet, the head row and the body share the inset, measured by what the eye sees: a row's
first mark (a disc, a pill, a callout, an icon) starts on the inset, centered on the title's first
line; no row hangs its mark in a gutter. A strip of tabs hangs its padding outside the inset, so the
first tab's icon or word is on it.

A sheet on the ground is an object: the surface stroke (`--border-surface`) and the container radius,
with the parts that paint at its corners (a head band, the last row) rounded to match rather than
clipped, so its menus still open out. The gate's `squareRule` flags any sheet that isn't, except
the parts of a whole (steps joined edge to edge, a full-bleed bar) and controls, which keep their
own radius.

**The front page is editorial.** The signed-out front page (`pages/-/front.astro`) is set like a
magazine spread, not an app page. It doesn't take the app's section-head inset: its chapter heads
are flush with their text. Nor does it take the sheet radius: it draws its own objects, such as a
speech bubble with its tail corner and a board in miniature. So `insetRule` and `squareRule` hold
only pages in the app shell (`Layout.astro`'s `main > .page`). Every other rule still holds the
front page: its words keep their baseline, and it fits its width in both engines.

A control's words sit in its middle: the middle of their cap height is the middle of the box inside
its border. Centering the line box isn't the same thing (a font's ascent is taller than its
descent), and a fixed height over a short line rides the words to the top. The gate's
`centerRule` measures every painted control (a border, or a fill of its own) on one line against the
font's own metrics, and flags one more than 1.5px off. Layout is in CSS pixels, so what it reads at
1x holds at 2x and 3x.

**One h1.** A page has one h1, its subject: the pull request, the issue, the file, or
the repository itself on its front page and its folders. The repository header is a heading only there (RepoHeader's
`primary`); elsewhere its name is a link. Markdown shown inside a page with its own subject (a
README, a status, release notes) goes through `nested()` (lib/nest.ts): its headings keep their
look and read one level deeper. The gate's `h1Rule` counts the level-1 headings assistive
technology reads on every page.

**A table's rows.** Each body row of a `table.data` is one band, whatever its cells hold: a cell
stays a table cell (put a flex row inside it, never on it: a `th` made `display: flex` leaves the
table, and the row's height and background stop at it), it paints no background of its own, and
one-line rows are all one height. The gate's `rowRule` checks all three. A folder's files are not a
table: they are FileList's rows, under RefBar's one line of ref context (the branch picker, the
path, Watch and Clone), on the front page and every folder alike.

**Widths.** A box takes its column's width. The reading measure (`--measure`, 68ch) belongs to the
text inside it, so a paragraph, a list or a heading stays readable however wide the window is, while
tables, code, diagrams and pictures may use the box's full width. An outline, when a document has
one, sits inside the box at its right, as part of the same width. Nothing reserves a track it
doesn't fill. The reason: on a wide window (the owner's is 2000px) a box sized to its text sits
narrower than the bars and headers above it, with an empty strip beside it, and the page reads as
broken. A wide box with a readable line inside it reads as one thing. Document.astro is the
pattern: the file's box at full width, the prose at the measure. The UI gate's `widthRule` flags a
box that stops more than 96px short of its column with nothing beside it. A centered card standing
alone (an error page) and a box in a `narrow` page are exempt.

**Spacing.** Every padding, margin and gap is one of the levels in `tokens.css`: `--space-pair` (an
icon and its own word), `--space-inline` (between things in a line), `--pad-row` (inside a row, which
centers its content), `--pad-sheet` (a sheet's head, body and foot), `--gap-rows` (between items in a
stack, 0 when rows are ruled), `--gap-section` (between sections); `--pad-inline` is the one inset
they share. Components own no outer margin: the parent stack spaces them. Control anatomy (a
button's or chip's own padding) and drawn data marks keep their values with the reason written
beside them, `/* spacing: … */`. `node tests/ui/spacing.ts` lists every padding, margin, gap and
radius off the levels (`--summary` for counts; `--strict` fails on any).

**Diffs and syntax.** `--diff-add-bg`, `--diff-del-bg`, `--diff-hunk-bg` (three distinguishable
backgrounds in both themes; dark diffs lighter than before). `--syntax-comment|keyword|string|constant|
function|type|tag|deleted` for the engine's token classes (`t-c t-k t-s t-n t-a t-f t-t t-g t-i t-d
t-h`), each ≥ 4.5:1 on every surface and both diff backgrounds;
comments too, and not italic (no italic cut ships).

**Space, size, depth, layers.** `--space-1` … `--space-8` = 4, 8, 12, 16, 24, 32, 40, 48 px;
`--card-pad` 20px, the same inside every sheet on a page. `--control-sm|md|lg` 28/32/40. `--shadow-sm`,
`--shadow-card` (sheets on the ground), `--shadow-overlay` (menus). In dark, overlays rely on a
lighter surface and a border more than a shadow. `--z-sticky`, `--z-header`, `--z-overlay`, `--z-skip`.
`--focus-color`, `--focus-width`, `--focus-offset`. `--page-max` (80rem), `--page-pad`; breakpoints
(literal in media queries): sm 34rem (544), md 48rem (768), lg 63.25rem (1012), xl 80rem (1280).

The names from before the token split (`--bg`, `--surface`, `--accent`, `--muted` …) remain as
aliases at the end of tokens.css for older page styles; new code uses the names above.

Stylesheets, in cascade order: `tokens.css`, `base.css` (reset, type, links, focus, utilities),
`shell.css` (header, menus, drawer, repo header, page frame), `components.css`, `content.css`
(feeds, diffs, timeline, phone cards). `global.css` only imports them.

## Components (`apps/web/src/components`)

Each has typed `Props` and a doc comment with an example; `/-/ui` renders them all.

| component                                        | use it for                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | key props                                                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `Icon`                                           | Octicons (MIT, vendored in `icons.ts`), 16px, currentColor                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `name`, `size`, `label` (omit = decorative)                                                                                                |
| `IdentityMark`                                   | the mark: a user's or agent's critter on its tile, **slab agent, round user**; an org's letter on a softer square (see Tokens, "Identity is not status"). Decorative beside a visible name (aria-hidden); its unseen letter is its baseline                                                                                                                                                                                                                                                                                          | `name`, `kind`, `size` 16–96                                                                                                               |
| `Who`                                            | an identity inline: mark + linked name. Only agents are labeled (as GitHub marks bots): `showKind` adds a visible "agent" Label, and without it screen readers still hear "(agent)"; users and organizations get none, their mark is the cue                                                                                                                                                                                                                                                                                         | `name`, `kind`, `link`, `showKind`, `size`                                                                                                 |
| `Button`                                         | actions; with `href`, a link that looks like one. Default is a sheet-colored square button; primary is ink (clay in dark); invisible is muted, clay on hover (a quiet act beside its thing); `.btn-merge` is the one green                                                                                                                                                                                                                                                                                                           | `variant` default/primary/danger/outline-danger/invisible/link, `size` sm/md/lg, `icon`, `block`, `disabled`, `type`, `name`, `value`      |
| `Label`                                          | a neutral fact (Private, a role, push/review/merge)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `variant`, `size`                                                                                                                          |
| `StateLabel`                                     | a state: icon + word + color; `kind` picks the icons (table below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `state`, `kind` pull/issue/review/run (default pull), `label`, `size` (sm in tables)                                                       |
| `Badge`                                          | compatibility: routes states to StateLabel, the rest to Label                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `value`, `label`, `plain`                                                                                                                  |
| `Counter`                                        | a count on a tab, heading or filter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `n`, `srLabel`, `max`, `variant`                                                                                                           |
| `UnderlineNav`                                   | tabs between pages (repository, Code views, profile, pull request), with the overflow chevrons                                                                                                                                                                                                                                                                                                                                                                                                                                       | `label`, `items[{label, href, icon, count, countLabel, current}]`                                                                          |
| `SubNav`                                         | a segmented control: views of one thing, never a filter                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `label`, `items[]`                                                                                                                         |
| `ListState`                                      | a list's state (Open / Closed / All), in its ListSheet head                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `label`, `items[]`                                                                                                                         |
| `Breadcrumbs`                                    | where the page sits (Layout's `crumbs`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `items[{label, href}]`                                                                                                                     |
| `PageHeader`                                     | the page's h1, status, actions, context                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `title`, `description`, `mono`; slots `status`, `actions`, `description`                                                                   |
| `Flash`                                          | outcome of a form post, warnings, info                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `variant` default/success/danger/attention, `title`, `focus`, `live`; slot `actions`                                                       |
| `Blankslate`                                     | an empty state: what would be here and how it gets here                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `title`, `icon`, `level`, `bare`; slot `action`                                                                                            |
| `Box`                                            | a sheet: bordered container on `--bg-canvas`, optional header on `--bg-subtle`; `.box-rows` / `.box-row` lists                                                                                                                                                                                                                                                                                                                                                                                                                       | `title`, `level`, `flush`, `danger` (Danger zone border), `id`; slots `actions`, `footer`                                                  |
| `DataTable`                                      | tables of records; cards on phones                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `caption`, `captionHidden`, `cards`; cell classes `wide`, `clip`, `num`, `data-label`                                                      |
| `Pagination`                                     | paging under a list that is the page's subject: by cursor (Newest, Newer, Older) or by number (Previous, 1 … 4 5 6 … 12, Next). "Long lists" below                                                                                                                                                                                                                                                                                                                                                                                   | `label`, `newest`, `newer`, `older`; `page`, `last`, `next`, `href(n)`                                                                     |
| `MoreRow`                                        | "N more · Load more" where a list inside a page is cut; a link that works without JavaScript, filled in place with it. "Long lists" below                                                                                                                                                                                                                                                                                                                                                                                            | `list`, `n` (Tally), `noun`, `href`, `kind`, `as`, `tone`                                                                                  |
| `MenuFilter`                                     | a menu past its first page: a field that narrows it on the server, and how much of it is shown. "Long lists" below                                                                                                                                                                                                                                                                                                                                                                                                                   | `name`, `value`, `label`, `shown`, `total`, `noun`, `hash`                                                                                 |
| `Count`                                          | a count in words that's true or says it's a lower bound: "128 members", "100+ collaborators" (heard "at least 100"). `Counter` takes a Tally too                                                                                                                                                                                                                                                                                                                                                                                     | `n` (Tally or number), `one`, `many`, `why`, `quiet`                                                                                       |
| `Menu`                                           | dropdown on native `<details>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `label`, `icon`, `caret`, `align`, `summaryClass`, `open`; slot `summary`                                                                  |
| `BranchPicker`                                   | the current branch or tag on one button, opening a list of branches and tags as links (a Menu: works without JS, the whole list scrolls; with JS a filter field narrows it, Enter takes the first match). The Overview and commits use it; no Switch button. Styles: `styles/components/branch-picker.css`                                                                                                                                                                                                                           | `current`, `branches`, `tags`, `defaultBranch`, `href(ref)`, `all`, `label`, `align`, `open`                                               |
| `CloneMenu`                                      | Clone ▾: the HTTPS URL with copy, the credentials hint, and the ref's tar.gz · zip. On Code (the front page and the tree view), at the right end of the file toolbar; not in the repository header. The Overview, which has no file toolbar, shows a quiet Clone in About instead                                                                                                                                                                                                                                                    | `url`, `tarGz`, `zip`, `open`                                                                                                              |
| `Confirm`                                        | the dialog-less confirmation at `?confirm=`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `title`, `action`, `name`, `value`, `confirm`, `cancel`, `neutral`, `focus`; slot `fields` (inside the form: "type owner/name to confirm") |
| `Time`                                           | relative time with absolute in title and `datetime`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `at`, `title`                                                                                                                              |
| `StatusText`                                     | an agent's status in its own words, with the issues, pull requests and people it names linked                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `statuses/StatusLinks`, `statuses/WithLinks`     | what a status points to: each with its title, number and state. `WithLinks` puts them beside the words where its box is 44rem or wider, and under them where it isn't; a page with a column of its own places `StatusLinks` in a box named `status`                                                                                                                                                                                                                                                                                  |
| `agents/AgentStatus`                             | an agent in its own words, as a row in an `<ol class="said-list">`: who and when, its status with the first sentence strong, what stopped it, and what it names. /agents draws its list with it                                                                                                                                                                                                                                                                                                                                      |
| `Oid`                                            | short object id, full in title                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `oid`, `href`                                                                                                                              |
| `Ref`                                            | a ref, middle-shortened (`agents/…/billing-regions`), full in title                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `name`, `href`, `max`                                                                                                                      |
| `CloneUrl`                                       | a URL to copy: read-only input on one line (scrolls, never wraps), copy button, "Copied" announced; selects all on focus. CloneMenu uses it                                                                                                                                                                                                                                                                                                                                                                                          | `id`, `url`, `label`, `labelHidden`, `copyLabel`, `size`                                                                                   |
| `Steps`, `Step`                                  | numbered steps to somewhere, in order (Home's first run, an empty repository): each Step its number, title, words, and a button at the row's end (`action` slot); a step without one (a command in its words) takes the row to the edge. Shared words in `lib/start.ts`                                                                                                                                                                                                                                                              | `n`, `title`; slots: default, `action`                                                                                                     |
| `RepoStart`, `RepoSide`, `RepoReadme`            | a repository's shared parts (components/repo): the way to a first push when it's empty (clone, a token, the push, an agent; a reader sees only the URL); the side column (About with an optional quiet Clone, recent ref updates, access, open pull requests); the README in its box. The Overview and Code's front page both draw from them                                                                                                                                                                                         | `name`, `repo`, `url`; RepoSide adds `refs`, `log`, `openPulls`, `description`                                                             |
| `StartProject`                                   | starting a project from the Projects page (components/record): a name, and under a project already there or at the top; githost writes its `STATUS.md` in one commit by the writer. The empty state's action where there are none yet, else a box under the list                                                                                                                                                                                                                                                                     | `short`, `folders`, `base`, `values`                                                                                                       |
| `AppHeader`, `RepoHeader`                        | the shell (rendered by Layout): the chrome band and the repository band                                                                                                                                                                                                                                                                                                                                                                                                                                                              |                                                                                                                                            |
| `Specimen`                                       | /-/ui's frame: a component's name and purpose, then it twice, light and dark side by side, by each pane's `color-scheme` (every color is a `light-dark()` token). The dark copy is `inert` and hidden from assistive tech; its ids end in `-dark`                                                                                                                                                                                                                                                                                    | `title`, `note`, `wide`, `scope` (for a component with fixed ids shown more than once)                                                     |
| `.disc` (class)                                  | a state icon on a toned circle (merge requirements, checks, a row's lead)                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `tone-success/danger/attention/done/accent` (neutral without), `lg` (2rem, a 16px icon: a row's lead)                                      |
| `LogTable`, `CommitTable`, `ReviewTable`, `Diff` | domain lists built on the above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | see each file                                                                                                                              |
| `ActivityFeed` (`islands/`)                      | every feed (Activity, a profile, Repositories' Lately): one sheet, a row per act, read like Home's agents: the mark in a gutter, the name and "for ‹owner›", the act as a sentence ("opened ‹title› #15", "merged pull request #14 into main"), what someone wrote at reading color behind a rule, then the commit and session. Bookkeeping folds into its act (`lib/feedrows.ts`: a pull request's own ref, a branch moved by a merge). `live` polls and shows Pause in the sheet's head; without it, it renders once on the server | `initial`, `cursor`, `live`, `agent`, `repo`, `label`, `empty`                                                                             |

**The library's classes (`styles/components/`, one file each).** Shapes a page composes from,
with variants instead of overrides: a page that needs to reach into one is a sign it's missing
a variant. They load after `content.css`, and their link rules carry the same specificity as
base.css's, so they win wherever they're used. `/-/ui` shows each one under "Lists".

| class                | use it for                                                                                                                                                                                                                                                      | variants                                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `.sheet`             | the surface: hairline, canvas, the card's lift, square. Holds `.sheet-rows`, or `.sheet-group`s (each a small muted `.sheet-group-h` over its rows)                                                                                                             | `padded` (a card: one item, not rows), `tone-success` (the edge mixed toward a role) |
| `.sheet-stack`       | a list of separate sheets (cards), 12px apart                                                                                                                                                                                                                   |                                                                                      |
| `.item-row`          | one item in a sheet: a 2rem lead (a mark or `.disc.lg`), `.item-main` (`.item-title`, then `.meta-line`s and a why), and one `.item-act` or a time; a hairline between rows. On a phone the act drops under the title                                           | `roomy` (16px: rows whose item is the subject: agents, repositories)                 |
| `.meta-line`         | the line under a title: 13px, muted, 24px tall so its links are 24px targets. Its links are **ink links**                                                                                                                                                       |                                                                                      |
| `.ink-links`         | ink links in any line of words: ink, regular weight, a hairline underline in `--border-default` (ink on muted is under 3:1, so the underline is the cue that isn't color), clay on hover and focus. A `Who` keeps its own name style; prose keeps its own links |                                                                                      |
| `.sec-head`          | a section's head above its sheet: the h2 (20px), a `.count-quiet` after it, and at its right one `.see-all` link or `.sec-acts`; `.sec-sub` under it                                                                                                            |                                                                                      |
| `.count-quiet`       | a count after a head: a quiet number. `Counter` (the pill) is for tabs and filters                                                                                                                                                                              |                                                                                      |
| `.see-all`           | a section's one "see all" link: muted, no underline, clay and underlined on hover                                                                                                                                                                               |                                                                                      |
| `.blankslate.inline` | one dashed line where a section's sheet would be, for a section that's empty for now                                                                                                                                                                            |                                                                                      |

**The conversation (`components/collab/`)**, composed on the pull request page and shared with
issues. Its reading order is the design: the title and its state, with a "Next ·" line saying what
happens next; then the conversation on a rail, each author's mark in the gutter; then the merge
panel; then the viewer's own review. Each piece and why it is the way it is:

| component                                          | what it is, and why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PullHeader`                                       | the 30px title (`--text-title`, sans, tight tracking), the state pill, and "Next · …". Size and position lead, not weight                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Comment`, `EventRow`, `EventNote`, `ReviewThread` | the rail: comments are sheets with prose at 15/1.6; events are a quieter 14px line of the same document, not fine print. `EventNote` is a line drawn as an event that says what the timeline leaves out and links it. Reply has its icon and a gap, and darkens on hover                                                                                                                                                                                                                                                                                                                                                                                                     |
| `Reactions`                                        | reaction counts as square bordered chips; the add control (a smiley) appears on its comment's hover or focus, and always where reactions exist, so it doesn't repeat down the page. Touch screens keep it shown                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `MergeBox`                                         | the second landing: a head tinted in the verdict's color with a 20px headline in the state's words ("Review required", "Ready to merge"), a subline saying what's needed, then each requirement as a two-line row on a `.disc`, with the checks folded in as the last row (`ChecksSummary row`). Its state icon also ends the rail                                                                                                                                                                                                                                                                                                                                           |
| `ReviewForm`                                       | **Review**, the page's signature, below the merge panel: "Review on ‹sha›", then three equal answers, Approve, Request changes, Request a review (from someone else, in your place if yours was requested), each named by its effect, from the decisions API's `viewer` fields (the author gets "Request a review" with that answer only; a reader the reason, and that comments are still open). The sheet has a firmer edge and its head on `--bg-subtle`, so it reads as a different kind of surface, not a louder one. Keys A/R/K show on hover or focus. The act reads "Send", muted, until a choice is made, then names it in the primary: the one primary on the page |
| `Composer`                                         | the comment box at the end. `quiet` makes Comment secondary when another act leads the view. Give it `here` (the issue or pull request) and it carries the reach line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `Reach`                                            | the reach line under a comment box (Composer, the issue file's form): a row per agent the draft mentions, its state first, then when it will read the comment: after the step it's on, or woken. There's no choice to make, and it's the same whoever writes. It reads web's `GET /-/read/reach` once per completed mention; the words are `lib/reach.ts`                                                                                                                                                                                                                                                                                                                    |
| `Sidebar`                                          | one sticky sheet beside the conversation: diffstat, reviewers, who's in the conversation (users and agents side by side, with their kind), then assignees, labels and milestone with Edit at the heading's right                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

**StateLabel by kind.** The word defaults to the state (underscores become spaces); pass `label`
to change it. A state a kind doesn't list falls back to the merge states (clean, fast-forward,
conflict, unknown).

| kind             | state → icon, color                                                                                                                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pull` (default) | open → git-pull-request, accent · draft → git-pull-request-draft, neutral · closed → git-pull-request-closed, danger · merged → git-merge, done                                                |
| `issue`          | open → issue-opened, accent · reopened → issue-reopened, accent · closed / completed → issue-closed, done ("closed") · not_planned → skip, neutral ("not planned")                             |
| `review`         | approved → check-circle, success · changes_requested → file-diff, danger · rejected → x-circle, danger · commented → comment, neutral · dismissed → x, neutral · pending → dot-fill, attention |
| `run`            | queued, pending → clock, attention · in_progress → dot-fill, attention · success → check-circle, success · failure → x-circle, danger · cancelled → stop, neutral · skipped → skip, neutral    |

Examples:

```astro
<PageHeader title={r.title}>
  <StateLabel slot="status" state={r.state} />
  <Button slot="actions" variant="primary" type="submit">Merge</Button>
</PageHeader>

<Flash variant="success" title="Done." focus>Merged into main as <Oid oid={sha} />.</Flash>

<Blankslate icon="git-pull-request" title="No open reviews">
  Agents open one with <code>git push origin HEAD:refs/for/main</code>.
</Blankslate>

<DataTable caption="Open reviews, newest first">
  <thead><tr><th scope="col">Title</th><th scope="col">Author</th></tr></thead>
  <tbody>{reviews.map((r) => <tr><td class="wide"><a href={pullPath(name, r.id)}>{r.title}</a></td><td class="clip"><Who name={r.author} kind={r.authorKind} /></td></tr>)}</tbody>
</DataTable>
```

## Rendered Markdown (`.markdown`)

Engine-rendered HTML (READMEs: the engine's `readme` action, pulldown-cmark + ammonia) goes in a
`.markdown` wrapper; content.css styles it with tokens only, in both themes:

```astro
<article class="markdown" aria-label="README" set:html={readme.html} />
```

It styles exactly what the engine emits, plain CommonMark + GFM: h1–h6 (`id="user-content-…"`,
offset for anchors), p, a, ul/ol/li, task lists (`li > input[type=checkbox][disabled]`),
blockquote, `pre > code.language-x`, code, tables (alignment from inline `text-align`), img
(max-width 100%), hr, del, `sup.footnote-reference`, `div.footnote-definition`. Code blocks and
tables scroll sideways inside their own frame, so the page never does. /-/ui has a sample of each.

### Mermaid diagrams

A fenced ` ```mermaid ` block renders as a diagram, as on GitHub, wherever Markdown is rendered:
READMEs and `.md` file views (`.markdown`) and comments (`collab/Body.astro`, `.body-text`). The
server doesn't change: it still emits the block as sanitized code (`pre > code.language-mermaid`),
and the sanitizer lets nothing new through. `components/Mermaid.astro`, included once in
`Layout.astro`, is a tiny script that looks for such blocks and, only if it finds one, imports
mermaid (self-hosted from npm, its own chunk; pages without a diagram load none of it). It renders
each with `securityLevel: "strict"` and no HTML labels, themed from the tokens (paper, ink, muted
lines, clay only for the accent), puts the SVG in a `.mermaid-figure` after the code and hides
the code. If JS is off or a diagram fails to parse, the code stays visible as it was. It redraws
when the color scheme changes. It makes no request to the API, so no page's subrequest count moves.

## Actions: one primary

A view has one primary: the action it is for (Create, Submit review), in `--bg-primary`, warm ink
in light and clay in dark, so the eye finds it without it reading as a state. Merge is the one green
button (`.btn-merge`): green means good, and merging is what approved and clean lead to. Everything
else is a default button; where another act leads a view, a form that would otherwise be primary
steps back (Composer's `quiet`). Approve is never a second filled button beside Merge. Destructive
actions are `outline-danger` until confirmed.

## Voice

People steer agents; they don't work for them. Copy states the fact about the work (its state,
what's missing, what happened) and never says who is waiting on whom or who owes what. Names
say who did something, not whose turn it is. Buttons name their effect. Empty states say what
is absent and what would appear.

The owner: "Plain language is a virtue. Cargo culting is self-defeating. That doesn't mean dumb
it down. It means don't obfuscate. Be clear and direct." Say the thing in the words people
already use for it. Don't borrow phrasing because another product uses it, don't invent phrasing
to sound distinctive, and don't talk down. This holds for the UI, the docs and the front page alike.

Plain, conventional labels beat clever ones (the owner, 2026-12-12). A heading uses the name
people expect, GitHub's where it has one: "Agent activity", "Open questions", "Ready to merge",
"Reviewers", "Checks". A subline is there only when it adds a fact, stated flatly ("Approved by
you, with no conflicts or failing checks"); no second person where it isn't needed, no wit, no
"stands in the way".

Agents and people work together; work is credited to whoever did it. Say "started by" or "works
with", not "owned by"; "credited", not "accountable"; a grant gives room, it doesn't fence. The API
keeps GitHub's `owner`. "builder-7 for ines" stays: it says on whose behalf, not who owns whom.

| Before                                                                 | After                                                                 |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Waiting on builder-7, the author                                       | builder-7 is on the review comments                                   |
| Waiting on builder-7, the author: required checks are failing          | Required checks are failing                                           |
| Awaiting a verdict / Waiting on review                                 | Ready for review                                                      |
| Ready for you to merge / Ready: ada can merge                          | Ready to merge / Ready to merge: ada                                  |
| Blocked on conflicts                                                   | Has conflicts                                                         |
| Reject…                                                                | Send feedback…                                                        |
| Read                                                                   | View pull request / View comments / Mark as read                      |
| longest waiting first                                                  | least recently updated first                                          |
| a reviewer asked since the last push                                   | new review comments since the last push                               |
| The author needs to rebase onto main and push                          | Has conflicts with main in x                                          |
| builder-7 fixes and pushes                                             | (dropped: the failing check says it)                                  |
| It's a draft: it can't be merged until it's marked ready               | This is a draft pull request                                          |
| This run waits for approval                                            | This run needs approval and hasn't started                            |
| Waiting for a runner                                                   | No runner has picked this up yet                                      |
| action required (run state)                                            | not yet approved                                                      |
| You're all caught up                                                   | No unread notifications                                               |
| rejected (review event)                                                | requested changes on                                                  |
| What the agents did (Home)                                             | Agent activity                                                        |
| Your view is wanted (Home)                                             | Open questions                                                        |
| Yours to merge / You approved these and nothing else stands in the way | Ready to merge / Approved by you, with no conflicts or failing checks |
| Give feedback (review)                                                 | Request changes                                                       |
| One thing stands / 3 things stand between this and main                | 1 requirement not met / 3 requirements not met                        |
| Everything main asks for is in place                                   | All requirements are met                                              |
| Ready to land / Landing / Lands by (merge queue)                       | Ready to merge / Merging / Merges by                                  |
| Also changing these files                                              | Other branches changing these files                                   |
| It's yours. builder-7 is on it in #12                                  | Assigned to you. Linked pull request: #12 by builder-7                |
| No one is on this yet                                                  | No one assigned                                                       |
| In this conversation                                                   | Participants                                                          |
| Since you last looked                                                  | Agent activity (Home); New since your last visit (Overview)           |
| Full activity / Mark all as seen                                       | All activity / Mark all as read                                       |
| Being revised                                                          | Needs changes                                                         |
| Nothing at this address / Too many pages in a short time               | Page not found / Too many requests                                    |
| Not yet. (form errors)                                                 | Couldn't save.                                                        |
| This instance is yours.                                                | Instance claimed.                                                     |

Agents keep "Agents you started", never "Your agents": no possession framing for agents (the owner).

Agent-facing text (API errors, merge hints) follows the same voice: it says what is missing, not
who must act.

A run, job or check canceled before it began reads "Canceled · didn't start" (`took()` in
`lib/format.ts`), never "0 s", which would say it ran.

## Accessibility rules

Every page is checked with axe (WCAG 2.2 A/AA + best practice) in `tests/web/run.ts`; add yours
to its page list. Beyond what axe catches:

- **Contrast:** text ≥ 4.5:1, large text and UI boundaries (inputs, buttons, focus ring, the
  current-tab bar) ≥ 3:1, in light **and** dark. Only use the tokens; `apps/web/test` checks them.
- **Focus:** never remove the outline; `:focus-visible` gives the 2px `--focus-color` ring. After
  a form post redirects back, focus the outcome (`Flash focus` / `data-focus-on-load`).
- **Targets:** every control ≥ 24×24px (buttons 28/32/40, icon buttons 32, nav rows 44 in the drawer).
- **No color-only state:** states are words with icons (`StateLabel`); additions/deletions also
  `+`/`−`; links in running text are underlined (link blue vs body text is under 3:1).
- **Forms work without JavaScript:** every action is a `<form method="post">` with a redirect;
  menus are `<details>`; confirmations are pages (`?confirm=`). Scripts only enhance (Escape closes
  menus, "/" focuses search, copy buttons).
- **A refused save keeps what was typed:** redirect only when the save worked. When it's refused,
  answer the POST itself with the page: status 422, the reason in a `Flash`, and the fields filled
  from the form, not from storage. A redirect carries only the reason, and the person's words are
  gone. A short field, such as a filter, may go back in the address; prose never does.
  Where a page still redirects, the middleware (`lib/kept-words.ts`) catches the refusal of any form
  a browser sends and shows the words on a page of their own, finding them by field name: a new text
  area's name goes in `PROSE`, or in `NOT_PROSE` if it doesn't hold someone's writing. That's the
  net, not the design: a page whose main job is one form redraws itself.
- **Two people may be editing it:** send what the form was based on in a hidden field, and have the
  write answer 409 if that has changed. Show both versions, with the new one as the form's base, so
  saving again replaces theirs on purpose. `lib/projects/project-settings.ts` (`RefusedSave`) does
  both, and so does `lib/edit-conflict.ts` for an issue's or pull request's title and description,
  comments, line comments and reviews: each field carries `<field>_was`, and the object that stores
  the text compares it in its own transaction. The second read counts toward the page's ceiling in `tests/web/budget.ts`.
- **Landmarks and names:** one `<main>`; each `<nav>` and `role="search"` has a unique
  `aria-label`; icon-only controls carry `aria-label` with the visible meaning; decorative icons
  are `aria-hidden`.
- **Layout:** works from 390 to 1440 wide with no horizontal page scroll; wide tables become
  cards on phones (`DataTable cards`); long names and refs truncate with the full value in `title`.
- **Identity:** agents are square marks, users round, everywhere (shared decision 1).

## Narrow screens

Below 1012px the sections move into the ☰ drawer, and the header shows the current section's name
beside the brand (`.section-title`), so where you are is still visible. Every page fits 390px:
`scripts/ui-shots.ts` fails a shot whose page is wider than its viewport (`scrollWidth`). Wide
things (tables of code, long refs, segmented filters with five or more segments) scroll inside
their own frame or truncate.

Tabs (UnderlineNav) that don't fit scroll sideways: the Layout script scrolls the current tab into
view and sets `data-more="start|end|both"`, which fades the side that has more and shows a chevron
button over it. They snap to tab starts, so the leading edge never shows a word's tail. A SubNav is secondary: below 640px, up to four
segments share one row and five or more wrap onto more rows as separate segments, so none hides off
the edge. Diff code soft-wraps below 640px (the line numbers and +/- marker stay in their cells,
a continuation line hangs 2ch in); desktop keeps one line per line and scrolls.

**Dropdowns.** Every `<select>` draws our chevron (a token-colored triangle, its 16px box 12px in
from the right edge, the text 8px clear of it), and every menu trigger (`.has-caret`: Clone, +,
the branch picker, filters) has its caret 12px in and 8px from its label. Under forced colors a
select is native again and draws its own arrow.

**Separators in a meta line** (CommitWho): each "·" belongs to the item after it and is clipped
when that item starts a line, so no wrapped line starts or ends with one. Use the same pattern for a
new meta line that can wrap. The header's icon
buttons mark the page you're on with `aria-current="page"` (the bell on /notifications).

## Long lists

A page reads one API page of a list (the budget, below), so every list longer than that page says
so and reaches the rest. What it does depends on what the list is to the page; the pieces are in
`components/` and `lib/paging.ts`, and `/-/ui` shows each under "Long lists".

- **The page's subject** (members, teams, collaborators, an org's repositories, agents, watches,
  activity, Actions runs, notifications): `Pagination` under it, as GitHub's list pages, and a
  true count in its head (`Count`, or the tab's `Counter`). By number where the API pages by
  number (`page`, `last` from the Link header, the total from `x-total-count`); by cursor (Newer,
  Older) where it pages by cursor or time. Two lists on one page page separately
  (`members_page`, `teams_page`), and Change…, Remove… and posts keep where each was.
- **A list inside a page** (a conversation's timeline, reviews and inline comments, a pull's
  commits, check runs, a run's jobs): the first page and the newest stay, and a `MoreRow` stands
  where the middle is, "140 more commits · Load more". `moreWindow()` reads page 1, then the slice
  Load more asked for (`?<list>_page=`) and the last page together: at most three reads, whatever
  the length. Load more is a link: without JavaScript it opens the page with that slice in place
  (an "N earlier · Show" row above it when slices were skipped), at `#<list>-chunk`; with
  JavaScript a click fetches the same URL, one request per click, and moves its slice
  (`data-more-chunk`) and next row into the list (`data-more-list`), focusing the first new item.
  A conversation (`lib/timeline.ts`) is the same on the rail: its first 50 entries and last 50
  from one bundle call (`…/issues/:n/page`, `?timeline_from=`), "152 more items · Load more"
  between; line comments outside a review go in the run their time falls in.
- **A list whose few rows matter** (a commit's checks): the host orders it so they come first
  (`…/check-runs?sort=state`: failing, in progress, then the rest), so no page leaves one behind
  Load more, and the line above it comes from the host's roll-up of them all, never the rows
  read. Where it says why something waits (the merge box), `ChecksSummary fold` lists only
  those that aren't passing and folds the rest into a row, "124 successful or neutral checks ·
  Show all" (`MoreRow kind="folded"`), linking to the full list.
- **A menu** (labels, milestones, assignees, hand-to, branch and check-name suggestions): once it
  has more than its first page, `MenuFilter` at its top narrows it on the server (the API's `q`,
  ours: `labels_q`, `milestones_q`, `assignees_q` on the issue page's `…/lists` bundle), saying
  "100 of 134 labels. Type to find the rest." A short menu stays a plain list. Where a typed
  value is accepted anyway (a team's name), a text field with the first page as suggestions does.
- **A count or tally drawn from a list** (Home's tallies, notification filters, "N with direct
  access"): from the API's total (`x-total-count`), or a lower bound that says so, "100+",
  heard "at least 100", its title saying why (a `Tally` with `exact: false`). Never the length
  of the page as if it were the list.

The gateway sends `x-total-count` (githost's addition, GitHub sends none) wherever it counts the
list in the same read: the collab lists (issues/http.ts `page()`), an org's members (to 1000)
and teams, a repository's direct collaborators. A list it can't count cheaply pages without it,
and its count is exact on its last page and a lower bound before.

`scripts/seed-lists.ts` makes lists past their pages on a seeded host (an org of 131 members and
60 teams, 134 labels, a 252-comment conversation, a 230-commit pull request, a repository with
121 direct collaborators), to look at each of these working.

## Budget: subrequests per page

The charter: every Worker invocation makes a small, fixed number of subrequests, whatever the
data. Each API call a page makes is one (the web Worker reaches the gateway over a service
binding), and the middleware counts them all and puts the total in `x-githost-web-subrequests`
on every response, redirects included. The `Budget` it uses enforces the gateway's `BUDGET`
(16): past it, the page fails.

- **Signed out, the shell costs 1**: a public repository's page charges the anonymous page-view
  limit, so the page's own calls fit the same ceiling. tests/web
  browses a public repository signed out and checks each page costs no more than signed in.
- **A stranger's page from the edge cache costs 2**: the page-view charge and the cache's match
  (no `Cookie` header at all, no `Authorization`; `x-githost-cache: hit`). A stranger's miss is the page
  plus the cache's match and put (`x-githost-cache: miss`), held to the page's ceiling without those
  two. The cache keeps a page for `STRANGER_TTL_S` (5 s) in `apps/web/src/middleware.ts`.
- **The shell costs 2**: who's signed in and the unread count (middleware, in parallel). It must
  not add calls. The repository header takes `detail` (and `openPulls`) from the page, so it
  costs nothing; a page that doesn't pass them pays 2 more. A new piece of the shell that needs
  data takes it from the page or from `Astro.locals`, never from a call of its own.
- **No count may grow with data.** Pages read one API page of a list (the API's own cap), never
  a loop over repositories, items or pages. Data a page needs per item comes batched in the
  list's answer, or isn't shown.
- **The audit** (`tests/web/budget.ts`, run by test:web) reads the header on every request
  tests/web makes and fails when a response lacks it, a page file has no ceiling (an unaudited
  page), a page is never requested, a request exceeds its page's ceiling, or a URL costs more
  after the worst-case seeding (105 repositories, more than a page lists; 105 issues; a 60-comment
  pull request timeline notifying the viewer; a 120-commit branch) than before it. A new page
  adds its ceiling there, measured: test:web prints the table.

Each page's ceiling (the shell's 2 included), measured at the worst case:

| page (`apps/web/src/pages/`)                    | ceiling |
| ----------------------------------------------- | ------- |
| `-/ui.astro`                                    | 2       |
| `404.astro`                                     | 2       |
| `500.astro`                                     | 2       |
| `[org].astro`                                   | 5       |
| `[owner]/[repo]/actions/index.astro`            | 6       |
| `[owner]/[repo]/actions/jobs/[id].astro`        | 7       |
| `[owner]/[repo]/actions/runs/[id].astro`        | 7       |
| `[owner]/[repo]/actions/runs/[id]/job/[job].ts` | 2       |
| `[owner]/[repo]/actions/workflows/[file].ts`    | 2       |
| `[owner]/[repo]/branches.astro`                 | 8       |
| `[owner]/[repo]/blame.astro`                    | 7       |
| `[owner]/[repo]/blob.astro`                     | 7       |
| `[owner]/[repo]/commit/[oid].astro`             | 10      |
| `[owner]/[repo]/commits.astro`                  | 8       |
| `[owner]/[repo]/compare.astro`                  | 7       |
| `[owner]/[repo]/index.astro`                    | 11      |
| `[owner]/[repo]/issues/[n].astro`               | 6       |
| `[owner]/[repo]/issues/index.astro`             | 10      |
| `[owner]/[repo]/issues/new.astro`               | 7       |
| `[owner]/[repo]/activity.astro`                 | 7       |
| `[owner]/[repo]/people.astro`                   | 5       |
| `[owner]/[repo]/pull/[n]/commits.astro`         | 7       |
| `[owner]/[repo]/pull/[n]/files.astro`           | 8       |
| `[owner]/[repo]/pull/[n]/index.astro`           | 11      |
| `[owner]/[repo]/pulls/index.astro`              | 6       |
| `[owner]/[repo]/reviews/[id].astro`             | 2       |
| `[owner]/[repo]/reviews/index.astro`            | 2       |
| `[owner]/[repo]/runs/[id].ts`                   | 3       |
| `[owner]/[repo]/search.astro`                   | 5       |
| `[owner]/[repo]/invitations.astro`              | 3       |
| `orgs/[org]/invitation.astro`                   | 3       |
| `[owner]/[repo]/settings/access.astro`          | 9       |
| `[owner]/[repo]/settings/branches.astro`        | 4       |
| `[owner]/[repo]/settings/index.astro`           | 6       |
| `[owner]/[repo]/tree.astro`                     | 7       |
| `activity.astro`                                | 3       |
| `agents/[...name].astro`                        | 8       |
| `agents/[...name]/sessions/[id].astro`          | 7       |
| `agents/index.astro`                            | 6       |
| `index.astro`                                   | 6       |
| `new.astro`                                     | 4       |
| `notifications/index.astro`                     | 4       |
| `orgs/[org]/people.astro`                       | 5       |
| `orgs/[org]/settings.astro`                     | 9       |
| `orgs/[org]/settings/runners/[id].astro`        | 4       |
| `orgs/[org]/settings/runners/index.astro`       | 5       |
| `orgs/[org]/teams/index.astro`                  | 4       |
| `orgs/index.astro`                              | 3       |
| `pulls.astro`                                   | 3       |
| `r/[...path].ts`                                | 2       |
| `repos.astro`                                   | 4       |
| `reviews.astro`                                 | 2       |
| `search/index.astro`                            | 4       |
| `seen.ts`                                       | 2       |
| `settings/agents.astro`                         | 3       |
| `settings/index.astro`                          | 2       |
| `settings/profile.astro`                        | 3       |
| `settings/runners/[id].astro`                   | 3       |
| `settings/runners/index.astro`                  | 4       |
| `settings/tokens.astro`                         | 12      |
| `signin.astro`                                  | 1       |
| `signout.astro`                                 | 3       |

The issue and pull request pages read their collab data in bundles: fixed gateway routes that
run existing GETs in one invocation (`…/pulls/:n/page`: the pull, its reviews and review comments
from one Repo DO call; `…/issues/:n/page`: the issue and its timeline's window, head, Load more slice and tail, from one Repo DO call; `…/issues/:n/lists`: labels,
open milestones, assignees; their gateway ceilings are in tests/api/audit.ts). The pull request
page went from 15 to 9 (repo + those three, where it made ten calls), the issue page from 10 to 6
(repo + the last two, where it made seven), and the Files changed tab from 8 to 6 (repo, `…/pulls/:n/page`
and the files with highlighting); the rest is the shell's and the page's fixed calls.

## Checking your page

`node scripts/ui-shots.ts --shoot --only <ids>` shoots light and dark at 1440 and 390 through
the platform browser, each full page in one frame with a caption band saying what it is (page,
commit, day or night, width); add your page to its list. Once the host is served and seeded, a page
takes a second or two. `--readme` retakes just the README's seven images, with no band (they are the product
shown to the world), and the commit the README names; run it when a landing changes how those
pages look. `--states` crops each interaction state at 2x. `--rows` crops dense text rows (Lately, a
review timeline, a table) at 2x (`--scales 1,2` adds 1x), to check names, refs and labels sitting on
the text's baseline up close.

**What the checks are for.** The page's look is the designer's call, made by looking at the whole
page; the checks don't second-guess it. They do two things: hold the committed design still (any
pixel that moves without its baseline moving with it is a regression), and catch defects a reader
would call broken whatever the design is: a page you can't use with a keyboard or screen reader,
text too faint to read, a phone page that scrolls sideways, a name or icon that has dropped off its
line. How state is shown, which shapes, colors and weights a page uses: none of that is checked,
and a check that encodes a preference about it doesn't belong in the gate.

What is checked, and where:

- **Layout:** every page, at 1440 and 390, measured in the DOM (`pnpm test:ui`, below). No pixels
  are compared, so an intended visual change needs no retake.
- **Accessibility:** axe (WCAG 2.2 A and AA) on every listed page in jsdom (`pnpm test:web`,
  `apps/web/test/ui.test.ts`) and, with `$PROGRAM_BROWSER` set, in real Chrome, where contrast,
  target size, link-in-text-block and scrollable-region-focusable can be computed; the design
  tokens' contrast pairs (text 4.5:1, controls and focus ring 3:1, `apps/web/test/contrast.test.ts`);
  a visible focus indicator on every stop of the first 30 Tabs and on the skip link; pressed
  buttons keep 4.5:1 text. Run `pnpm test:web` with `$PROGRAM_BROWSER` set before landing UI changes.
- **No sideways scrolling:** no page is wider than its viewport, on every page in `scripts/ui-pages.ts`
  at both widths (`tests/ui/rule.ts`
  `overflowRule`, which names the deepest elements past the edge). `pnpm test:web` checks it too.
- **Things on their line** (`tests/ui/rule.ts` `baselineRule`, measured from Range rects and the
  fonts' metrics): text in a sentence shares the line's baseline, and a box beside text sits on
  that text.
  1. _Text on the baseline, within 0.5px._ Names, refs, oids, links and labels in a sentence: any
     atomic inline (`inline-block | inline-flex | inline-grid | inline-table`) with text of its
     own (`.who`, `.ref`, `.oid`, `.label`, `.state`) has its text's baseline compared with the
     nearest text of the line around it. Two causes seen so far: an inline-flex box takes its
     baseline from its first item, so align its items by `baseline`; an `overflow: hidden`
     inline-block takes it from its bottom edge, so clip with `overflow: clip`.
  2. _A box on its text, within 2px of the cap height's middle._ An avatar or mark beside a name
     (`.who > .mark`), a count (`.counter`, `.count`) and an icon in a line of text (an `svg` up to
     24px tall with text beside it). The 2px is a defect's tolerance, not a target: a box centered
     on the cap height or on the x-height passes, an icon that has visibly dropped off its line
     doesn't.

To run the DOM checks on any branch without the rest of the gate: `pnpm ui:rule` (the gate's
pages), `pnpm ui:rule --only needs-you,pull`, or `pnpm ui:rule --paths /pulls,/acceptance/atlas/commits`
(any paths, on the seeded host); `--rule baseline` or `--rule overflow` runs one; `--debug` lists
every measurement, passing or not. It serves and seeds, then reads the DOM: no captures.

### The UI gate: layout defects on every page (`pnpm test:ui`)

It's the gate's suite `ui` (`tests/ui/run.ts --rule all --every-page`), which runs on main and not on a landing;
`pnpm test:ui` runs it. It serves and seeds the demo (`scripts/demo-system.ts`),
takes the session of the story's first administrator and opens every page `scripts/ui-pages.ts` lists at 1440
and 390, six at a time per width, by day (the checks measure geometry, which the moods share;
axe checks contrast in both). Each must answer its expected status and pass the checks in the DOM: the overflow
check as the page loads, then, with every `<details>` open, the line checks and the inset rule above.
Wherever the platform gives a WebKit endpoint (`$PROGRAM_WEBKIT`), the same views run in WebKit too,
Safari's engine and the owner's browser, beside Chromium's in the same serve and seed (the pages take
about 400 s instead of 200 s; the seed, about 9 minutes, is shared); `--engines chromium,webkit` asks for a local Playwright WebKit where there is no
endpoint, `--engines chromium` leaves it out. WebKit is measured, not compared with Chromium: a
WebKit view fails on its own overflow, lines, insets and headings. A failure names page, theme,
width and the element, and `webkit` after the width when only WebKit's view failed it. It compares no pixels and takes no images, so a
visual change costs no retake and no commit of images: look at your pages with `pnpm ui:shots`, and
prove a refactor moves nothing with `pnpm ui:same` (below). `pnpm test:ui --plant baseline|overflow`
plants a violation in every page to see a failing run. web's `apps/web/test/ui.test.ts` runs axe
(WCAG 2.2 AA) on its pages at 1440 and 390, light and dark.

**Captures and the owner's display.** `Page.captureScreenshot` makes Chromium take a macOS
"Capturing" display-sleep assertion for its duration (`WebContentsImpl::IncrementCapturerCount` with
`stay_awake`; `pmset -g log | grep Capturing` shows one per screenshot). Page loads take none, and
neither does a DevTools screencast frame (`Page.startScreencast`, a frame-sink capturer), which is
byte-identical to a screenshot. So the gate takes every image as one screencast frame
(`tests/ui/shoot.ts` `capture()`), checks its size and scroll offset, crops a 390px viewport out of
Chrome's 500px minimum window, and fails the run when no usable frame comes: there is no screenshot
fallback.

**Trustworthy under load.** A gate that needs reruns to go green trains everyone to ignore red, so
the flakes a loaded machine makes are handled inside one run, never by rerunning:

- _A frame from before the last tiles rasterize_ (a code block blank at a strip's edge): every
  strip is a frame that the next frame, taken after the page settles again, matches pixel for
  pixel. A frame that differs from the one before it is retaken, up to 5 frames, then the capture
  fails (`AGREE_FRAMES` in `tests/ui/shoot.ts`).
- _A whole load drawn differently_ (every glyph's anti-aliasing, once): its frames agree with each
  other, so a view that differs from its baseline is shot again on a fresh load and fails only if
  that differs too. A real change differs on every load; the run lists any view that matched only
  the second time.
- _A screencast that sends nothing_ is restarted once.

`node tests/ui/run.ts --dry-run` prints the plan with no browser. `web`'s in-browser axe pass and `unit`'s
in-browser checks (axe and keyboard, in the platform browser) run with every suite on main, not on a landing. Run unit's yourself with `UI_TEST_BROWSER=1 pnpm --filter web test`
(opt-in, so a bare test run starts no Chrome; the platform browser when `$PROGRAM_BROWSER` is set).

`pnpm ui:shots --webkit` shoots the pages in WebKit (Safari's look, captions say so); WebKit has no
screencast, so there `capture()` takes Playwright's screenshot, drawn offscreen by headless WebKit
with no display-sleep assertion.

`scripts/ui-shots.ts` takes its images from screencast frames too, one per view, and so should any
batch of your own: `import { capture, captures } from "<githost>/tests/ui/capture.ts"`.
`capture(page)` is the viewport, `capture(page, { full: true })` the whole page (the window made as
tall as the page, one frame), and `capture(page, { clip })` a crop (CSS px relative to the viewport,
as `boundingBox()` gives), all at the page's devicePixelRatio. Each returns a PNG Buffer, or throws
when no usable frame comes (never a screenshot); `captures.n` counts them. Close the browser on every
exit path. No `screenshot()` anywhere in tests/web, apps/web/test or scripts:
`apps/web/test/no-capture.test.ts`.

**When your change should move no pixels** (a component factored out of page styles, a
stylesheet split): `pnpm ui:same <base>` (scripts/ui-same.ts) proves it on every page, not only
the gate's nine. It shoots every page and state in `scripts/ui-pages.ts` (focus shots aside),
light and dark, 1440 and 390, at `<base>` and at your committed tree, with the gate's capture,
normalization and comparison, and fails on any changed pixel, naming the page and writing its
diff to `.ui-same/diff/`. Nothing is committed. It checks the base out in place (commit first; it
always returns to your branch), seeds once, and serves your tree on the state the base left, so a
difference is never the seed's. Before shooting it opens every open pull request, since
lists show mergeability as last computed. It takes about twenty minutes a tree: run it under a
time bound.

**When your change moves pixels on purpose** (tokens, components, a page): there is nothing to
retake. Look at the pages it moves (`pnpm ui:shots`) and show them in your report.

## The docs' screenshots (`pnpm docs:shots`)

A docs page shows a page of the app with plain Markdown naming a page id from
`scripts/ui-pages.ts`: `![The pull request page](../shots/pull-branch.webp)`. The images are
generated, never made by hand. `pnpm docs:shots` serves and seeds githost, shoots every page the
docs name (light and dark, 1440 and 390, the first screen of each), and writes them to
`docs/shots/`. `docs/shots/shots.json` gives each shot's size, and `docs/shots/fingerprints.json`
records the commit they were taken at.

**Maintainer note: keeping them current.** A UI change can leave a docs screenshot showing the
page as it was. Nothing fails when that happens, and no landing waits for it. Instead, whoever
looks after the docs runs this after UI changes land, and as a release step:

```sh
pnpm docs:shots --stale
```

It shoots every page the docs name, but writes only the shots whose page changed, plus any that
are missing. The diff it leaves is exactly the stale shots. It prints the commit message to use,
`Docs shots: retaken for <commits>`, naming the `apps/web` commits since the last retake. Commit
`docs/shots` with that message, on its own. When nothing changed, it says so and writes nothing.

How it tells what changed: every page is read at the moment the seed ended, with the
local server's address shown as `githost.example`, so the same commit draws the same shots, give
or take a date a page prints in full. For
each first screen it records a fingerprint: every visible element's text, box and drawing styles
(`tests/ui/settle.ts`). A shot is retaken when its fingerprint differs from the one in
`fingerprints.json`. Pixels aren't compared, so anti-aliasing doesn't count as a change. Nor does
the wording of a relative time ("2 min ago"): the host's clock runs on while the seed works, so it
can differ by a minute between two runs of the same commit. After changing how the shots are taken
(`scripts/docs-shots.ts`, `ui-shots.ts --docs`, `tests/ui/settle.ts`), retake them all, without
`--stale`.

Without `--stale`, `pnpm docs:shots` retakes every shot. `pnpm docs:shots --check` shoots nothing.
It fails when a page names a shot that isn't a page id, or one with a cut missing (the /docs build
fails on those too).
