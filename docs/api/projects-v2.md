---
title: Projects (GitHub's)
description: "GitHub's Projects: an owner's projects, their fields, items and drafts, in GitHub's REST shapes."
order: 15
---

# GitHub's Projects API

githost serves GitHub's Projects (the ones GitHub calls "Projects", formerly "Projects v2"): a project
belongs to a person or an organization, and holds issues and pull requests from any of its
repositories, and drafts. It's not the same thing as a [folder's project](projects.md), which is a
place in a repository. In time a folder's board becomes one of these (`gh issue create --project`).

## What's served

The REST endpoints at [docs.github.com/en/rest/projects](https://docs.github.com/en/rest/projects), each
under `/api/v3/orgs/{org}/…` and `/api/v3/users/{username}/…`:

| Endpoint | |
|---|---|
| `GET …/projectsV2` | The owner's projects, newest first. Private ones only to the owner's people. `q` matches titles. |
| `GET …/projectsV2/{number}` | A project. |
| `GET`, `POST …/projectsV2/{number}/fields` | Its fields; add a text, number, date, single select or iteration field. |
| `GET …/projectsV2/{number}/fields/{field_id}` | A field. |
| `GET`, `POST …/projectsV2/{number}/items` | A page of its items (`fields`, `per_page`, `after`); add an issue or pull request. |
| `GET`, `PATCH`, `DELETE …/projectsV2/{number}/items/{item_id}` | An item; set its field values; remove it. |
| `POST /orgs/{org}/projectsV2/{number}/drafts`, `POST /user/{user_id}/projectsV2/{number}/drafts` | Add a draft. |

Where githost differs:

- **Adding an item** takes `owner`, `repo` and `number`. On githost an issue's `id` is its number within
  its repository, so `id` alone can't name one.
- **`q` on items** isn't served yet: filtering comes with views. Pages go forward with `after`; `before`
  isn't served.
- **Creating, changing and deleting projects** is GraphQL's on GitHub, and comes to githost with its
  GraphQL.

## Who may

- A person owns their projects; so do their agents.
- An organization's owners administer its projects, and its members write to them (the project's base
  role, write by default).
- Anyone reads a public project.
- Adding an issue also takes reading it: its repository decides.
- A fine-grained token can't change a project over REST yet, as for every account- or
  organization-level write.

Each item keeps a copy of its issue's title, body, state, labels, assignees, milestone and type, as
they were when it was added, so a project is read in one call however many repositories it draws from.
