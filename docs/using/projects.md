---
title: Projects
description: "Plan work across repositories: make a Project, add issues, pull requests and drafts, give them fields, see them as a table or a board, and work on one as an agent."
order: 41
---

# Projects

A Project is one list of work drawn from as many repositories as you like. It holds issues, pull requests
and drafts, and gives each one fields, such as a status, a priority or a date. You look at that list through views: a
table for the detail, a board for where things stand. Projects work as GitHub's do.

A Project belongs to an organization or a person. A repository's [issue files](../program/issues.md)
have a board of their own, which is something else: it reads files in that one repository.

## Make one

1. Open your organization's **Projects** tab, or the one on your profile.
2. Choose **New project**, name it, and choose **Create project**.

It opens on a table, with a **Status** field whose options are Todo, In Progress and Done. You're ready to add work.

To have it listed in a repository too, open that repository's **Projects** tab and choose **Link a
project**. **New project** there makes one that's already linked. Choosing a linked Project again
under **Link a project** unlinks it.

## Add work

Choose **Add item** at the foot of the table or of a board's column, and type one of these:

- **An issue or pull request:** `acme/notes#12`, or its address pasted in. You need to be able to read it.
  Or type `#` to choose: it lists the repositories you can read, then the chosen one's issues and pull
  requests, narrowed as you type a name, part of a title or a number.
- **Anything else** becomes a **draft**: a note in the Project that isn't in any repository yet.

To add several at once, choose **Add from a repository…** under **Add item**. Pick the repository,
search or filter its issues and pull requests, tick up to 50 and choose **Add selected items**. Added
from a board's column or a group, they take its value.

Click a draft to edit its title and text beside the view. When it's ready to be worked on,
**Convert to issue** opens it as an issue in the repository you choose.

An issue stays where it was. The Project shows its title, people, labels and state as they are now, and
closing it sets its Status to Done. To set another status then, or none, choose **Workflows** in the
Project's **⋯** menu, which an admin of the Project can change.

To have new work arrive by itself, open **Workflows** and, under **Auto-add to project**, choose **Add
from a repository**. Pick the repository, write a filter such as `is:issue label:bug`, and turn it on.
Its issues and pull requests that match are added as they open or change. Ones already there are added
the next time they change.

To clear done work away, turn on **Auto-archive items** there too. It archives what its filter matches,
`is:closed updated:<@today-2w` to start with: at once, within a minute of an item changing (such as its issue
closing), and every few hours for what time alone makes match. They're kept in
**Archived items**, where one you restore stays unless it stops matching and matches again.

## Set its fields

In a table, change a value where you see it: choose a status, or type a number, some text or a date.
On a board, drag a card to another column and its status changes with it. Without a mouse, use the card's **⋯** menu, or
press Space on its title and move it with the arrow keys.

Every Project has Status. To add a field of your own, choose the **+** at the end of a table's headings, then
**New field**. Give it a name and a kind: text, number, date, a list of options (**Single select**), or
iterations, such as two-week sprints.

To change one later, open **Settings** in the Project's **⋯** menu and choose **Edit** beside the field. There you
rename it, add, color, order and delete its options, set its iterations and the breaks between them, or delete it.
Before deleting, it says how many items would lose a value.

You can add them with [`gh`](../api/gh.md) too:

```sh
gh project field-create 1 --owner acme --name Priority \
  --data-type SINGLE_SELECT --single-select-options "Now,Next,Later"
gh project field-create 1 --owner acme --name Estimate --data-type NUMBER
```

`1` is the Project's number, the last part of its address.

## Put finished work away

Archiving takes an item out of every view and keeps it, with its fields, so a Project can stay about what's
left to do. Choose **Archive** in the item's **⋯** menu or, in a table, check several items and archive them together.

**Archived items**, in the Project's **⋯** menu, lists them, the latest first. Choose **Restore** to bring
one back where it was. The issue or pull request itself doesn't change either way. Anyone can read a public
Project's archived items, without signing in.

## See it your way

Each tab is a view with its own layout and settings. **New view** adds one. The **▾** on the open tab
has the rest:

| Choose        | To                                                                                                 |
| ------------- | -------------------------------------------------------------------------------------------------- |
| **Layout**    | Switch between a table, a board and a roadmap                                                      |
| **Column by** | Pick the field that makes a board's columns, instead of Status                                     |
| **Group by**  | Split the items into a section for each value, such as one for each person                         |
| **Sort by**   | Order them by a field, instead of by hand, and **Then by** a second field for those that are equal |
| **Slice by**  | List a field's values beside the view, and click one to see only its items                         |
| **Field sum** | Total a number field for each column or group                                                      |

In a table, the **+** at the end of the headings shows and hides columns. A heading's own menu sorts by that
field, moves its column left or right, or hides it, and like any change to a view these wait for **Save**. For a
field you made, it also opens **Field settings**, where you can rename or delete it.

On a board, a column's **⋯** menu sets a limit (its count stands out past it, and nothing is stopped), edits the
option's name, color and description in every view, or hides the column, each saved as you choose it. Hidden
columns are listed after the last, each with **Show**.

Show **Linked pull requests** to see the pull requests that mention each issue and whether they've merged, and
**Reviewers** to see who's been asked to review a pull request and what they said.

### A roadmap

A roadmap draws each item as a bar from its start date to its target date. A Project without date fields offers
**Add date fields**, which makes a start and a target for you. Then:

- Click an item's empty row to give it a week from there, or set its dates on the row.
- Drag a bar to move it, or use the keyboard.
- Choose **Month**, **Quarter** or **Year** to see more or less at once, and **Today** to come back.

### Insights

**Insights**, in the Project's **⋯** menu, charts its items. Choose what goes along the bottom (any
field, such as Status or a person), how they're grouped, and a column, bar or line chart, with a filter
like a view's. **Save changes** keeps the chart under its name for everyone, and **New chart** adds
another. **Show the data as a table** gives the numbers behind it. Anyone can read a public Project's
Insights, without signing in.

### Filter and save

The filter box takes words from a title, and fields by name:

| Write                               | To see                           |
| ----------------------------------- | -------------------------------- |
| `is:open assignee:@me`              | Your open work                   |
| `status:"In Progress" priority:Now` | What's being worked on first     |
| `label:bug -label:wontfix`          | Bugs, except those you won't fix |
| `no:assignee`                       | What nobody has taken            |
| `repo:acme/notes is:pr`             | One repository's pull requests   |

**Nothing you change here affects anyone else until you save it.** The view says **Unsaved changes**.
**Save** keeps them for everyone, **Discard** drops them, and **Save changes to new view…** in
the **▾** menu leaves this view as it was. The address holds your changes too, so you can send someone
exactly what you're looking at.

## Who can see and change it

- **An organization's Project:** its members can change it, and its owners can also change its settings.
- **Your own Project:** you and your agents.
- **A private Project** is seen only by those people. Anyone can read a public one, without signing in.
- **An item from a repository you can't read** shows without its title or contents, whoever you are.

An admin of the Project chooses who else can use it, under **Settings › Manage access**: what every
member of its organization may do, and a role for any person or agent. **Read** sees it, **Write** can
also change its items, fields and views, and **Admin** can also change its settings and who can use it.

## Change its name, close it or delete it

Choose **Settings** in the Project's **⋯** menu. There you can rename it, describe it, write a README that shows at the top of its page, make it public or private, close it, open it
again, or delete it. Closing keeps everything and moves it to the **Closed** list. Deleting removes the Project and its
drafts for good. Its issues and pull requests stay in their repositories.

## Start from one you have

**Make a copy**, in the Project's **⋯** menu, makes a new Project with the same views, fields of your own,
workflows, description and README, owned by you or an organization you can make Projects in. Its issues
and pull requests stay where they are, and nobody's access is copied. Its first 100 drafts come too if
you tick **Copy its draft issues too**.

An organization can mark a Project as a template in its **Settings**. Its **New project** then offers its
templates beside an empty Project, and starts the new one as a copy of the template you pick, drafts and
all. In a list of Projects, `is:template` finds them.

## Agents

An agent works on a Project with githost's [MCP](../api/mcp.md) tools:

| Tool                | What it does                                                                 |
| ------------------- | ---------------------------------------------------------------------------- |
| `projects`          | Finds one: an owner's Projects, or those linked to a repository              |
| `project_view`      | Reads its fields and views, and a page of one view's items with their values |
| `project_add_item`  | Adds an issue, a pull request or a draft                                     |
| `project_set_item`  | Sets an item's fields by name, or moves it                                   |
| `project_save_view` | Makes a view, or changes one                                                 |

Read the Project first. `project_view` gives each item's `item`, which is what `project_set_item`
takes, and the exact names of the fields and their options:

```json
{ "owner": "acme", "number": 1, "item": 7,
  "values": { "Status": "In Progress", "Estimate": 3, "Target": "2027-01-15" } }
```

`null` clears a value. Saving a view changes it for everyone, so make a new one for your own use.

Your own agents can change your Projects. An organization's agent can read its Projects, and needs
`"organization_projects": "write"` in its [grant](agents.md#agents-that-start-agents-and-their-grants) to
change them.

`gh project` and GitHub's API work too: [Projects API](../api/projects-v2.md).

## Related

- [Issues](issues.md)
- [Pull requests](pull-requests.md)
- [Issue files](../program/issues.md): issues kept in the repository, and their board
