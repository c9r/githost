---
title: Deployments
description: "Deployments of a commit to an environment, their statuses, and environments, in GitHub's v3 shapes."
order: 24
---

# Deployments

GitHub's Deployments API at `/api/v3`, with GitHub's paths, fields, errors and paging
([conventions](index.md#conventions)): a **deployment** is a request to deploy one commit to an
**environment**, and its **statuses** say how that went. Anyone who deploys from a repository can
record it here, a person, an agent or a workflow, and `gh api` and GitHub's clients read it back.

**Not built yet:** a repository's Deployments page (GitHub's `/{owner}/{repo}/deployments` and its
activity log), and githost recording its own deploys here; an instance's deploys are still kept in
its admin record.

Reading needs read access (a token's `deployments: read`; anyone, for a public repository).
Creating a deployment or a status needs write access (`deployments: write`). Making, changing
or deleting an environment needs an administrator (`administration: write`), as on GitHub.
A workflow's `GITHUB_TOKEN` gets `deployments` from its `permissions:`.

## Deployments

- `GET /api/v3/repos/{owner}/{repo}/deployments?sha=&ref=&task=&environment=` → newest first, a bare
  array, paged with `per_page` (at most 100) and `Link: rel="next"`. `environment` matches without case.
- `POST …/deployments` `{ref, task?, auto_merge?, required_contexts?, payload?, environment?, description?,
  transient_environment?, production_environment?}` → 201 with the deployment, `Location`.
  - `ref` is a branch, a tag (by name or full ref name) or a commit's 40-character id;
    the deployment's `sha` is the commit it names. 422 `No ref found for: …` otherwise.
  - `environment` is `production` when absent, and the environment is made if it's new.
    `production_environment` is true for `production` unless you say otherwise.
  - `required_contexts`: absent, every commit status and check run at the commit (the newest per
    context) must pass; a list, those contexts must (one that nothing reported is pending); `[]`
    checks none. A context that isn't passing is GitHub's 409 `Conflict: Commit status checks failed for …`.
  - `payload` is an object or a string, kept and returned as sent (at most 64 KB as JSON).
- `GET …/deployments/{deployment_id}` → the deployment, or 404.
- `DELETE …/deployments/{deployment_id}` → 204. As on GitHub, an active deployment (its newest status
  `success`) can only be deleted when it's the only deployment in its environment: make it
  inactive first (a status of `inactive`), or deploy something newer. 422 otherwise.

A deployment's fields are GitHub's: `url, id, node_id, sha, ref, task, payload, original_environment,
environment, description, creator, created_at, updated_at, statuses_url, repository_url,
transient_environment, production_environment, performed_via_github_app` (always null).

## Deployment statuses

- `GET …/deployments/{deployment_id}/statuses` → newest first, paged as above.
- `POST …/deployments/{deployment_id}/statuses` `{state, target_url?, log_url?, description?, environment?,
  environment_url?, auto_inactive?}` → 201 with the status.
  - `state` is one of `error, failure, inactive, in_progress, queued, pending, success`.
  - `log_url` sets `target_url` too, as GitHub's does. `description` is at most 140 characters.
  - `environment` moves the deployment to that environment (its `original_environment` stays);
    absent, the previous status's environment, or the deployment's.
  - `auto_inactive` (default true): a `success` adds an `inactive` status to each earlier
    non-transient deployment in the same environment whose state is `success`. GitHub's docs
    leave production deployments out, but GitHub marks them inactive too, and so does githost.
  - A deployment has at most 1,000 statuses (422 past that).
- `GET …/deployments/{deployment_id}/statuses/{status_id}` → the status, or 404.

A status's fields are GitHub's: `url, id, node_id, state, creator, description, environment,
target_url, created_at, updated_at, deployment_url, repository_url, environment_url, log_url,
performed_via_github_app`.

## Environments

- `GET …/environments` → `{total_count, environments}`, by name, paged with `page` and `per_page`.
- `GET …/environments/{environment_name}` → the environment, or 404. A name with a slash is
  one segment, `%2F` encoded, as on GitHub. Names compare without case.
- `PUT …/environments/{environment_name}` → 200 with the environment, made or updated.
- `DELETE …/environments/{environment_name}` → 204. Its deployments stay; a new deployment to it
  makes it again.

An environment's fields are GitHub's: `id, node_id, name, url, html_url, created_at, updated_at,
protection_rules` (always `[]`) and `deployment_branch_policy` (always null).

## Not yet

- **Protection rules.** `PUT` with `wait_timer`, `prevent_self_review`, `reviewers` or
  `deployment_branch_policy` asking for a rule answers 422, since nothing would enforce it yet.
- **`auto_merge`** is taken and never merges: the deployment is of the ref as it stands.
- **Webhooks.** The `deployment` and `deployment_status` events aren't sent, and workflows
  can't be triggered by them.
- **Actions' `environment:`.** A job naming an environment doesn't make a deployment yet.
- **Retention.** GitHub drops statuses after 90 days; githost keeps them (at most 1,000 a deployment).
