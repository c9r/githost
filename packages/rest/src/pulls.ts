// Pull requests (docs/api/v3.md): `POST /repos/:owner/:repo/pulls`. The Repo object opens the pull
// on the caller's seal and decides who may (its not-found covers a repository the caller can't
// read); rest resolves the names and shapes GitHub's pull request.

import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { pullShape } from "@githost/github-shapes/pulls";
import type { Account } from "@githost/github-shapes/users";
import { open as openPull } from "@githost/repo/pulls-client";
import type * as Pulls from "@githost/repo/pulls";
import type { Deps } from "./deps.ts";
import { namesOf, notFound } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  createPull: 3,
} as const;

/** GitHub's `POST /pulls` body, as the client sends it. */
export interface PullCreateBody {
  readonly title?: unknown;
  readonly head?: unknown;
  readonly base?: unknown;
  readonly body?: unknown;
  readonly draft?: unknown;
  readonly maintainer_can_modify?: unknown;
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

/**
 * A head as GitHub names it: `branch`, or `owner:branch` for the repository's own owner. A fork's
 * head needs its tip read from the fork's object, which this doesn't do yet: refused, not guessed.
 */
function headRef(head: string, owner: string): string {
  const colon = head.indexOf(":");
  if (colon < 0) return head;
  if (head.slice(0, colon).toLowerCase() !== owner.toLowerCase())
    throw invalid("a head in another repository isn't supported yet");
  return head.slice(colon + 1);
}

/** The ids a pull's shape names: its author, assignees, reviewers, and who merged or closed it. */
function accountIdsOf(p: Pulls.Stored): number[] {
  const i = p.issue;
  const actors = [i.author, i.closedBy, p.merged?.by ?? null].flatMap((a) =>
    a === null
      ? []
      : a.ownerId === null
        ? [a.accountId]
        : [a.accountId, a.ownerId],
  );
  return [...actors, ...i.assignees, ...p.requestedReviewers];
}

/**
 * `POST /repos/:owner/:repo/pulls`: a pull request from a branch of this repository. Calls:
 * directory repoByName (1), the Repo's POST /pulls on the caller's seal (1), then the names in
 * one directory batch (1).
 */
export async function createPull(
  deps: Deps,
  owner: string,
  name: string,
  body: PullCreateBody,
) {
  if (typeof body.title !== "string" || body.title.trim() === "")
    throw invalid("title is required");
  if (typeof body.head !== "string" || body.head === "")
    throw invalid("head is required");
  if (typeof body.base !== "string" || body.base === "")
    throw invalid("base is required");
  if (
    body.body !== undefined &&
    body.body !== null &&
    typeof body.body !== "string"
  )
    throw invalid("body must be a string");
  if (body.draft !== undefined && typeof body.draft !== "boolean")
    throw invalid("draft must be a boolean");
  if (
    body.maintainer_can_modify !== undefined &&
    typeof body.maintainer_can_modify !== "boolean"
  )
    throw invalid("maintainer_can_modify must be a boolean");
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const stored = await openPull(deps.collab, d.id, {
    title: body.title,
    body: typeof body.body === "string" ? body.body : undefined,
    head: { ref: headRef(body.head, d.owner), repoId: d.id },
    base: { ref: body.base, repoId: d.id },
    draft: body.draft,
    maintainerCanModify: body.maintainer_can_modify,
  });
  const names = await namesOf(deps, [], accountIdsOf(stored));
  const people = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  return pullShape(
    {
      origin: deps.origin,
      repo: { id: d.id, owner: d.owner, name: d.name },
      people,
      forks: () => undefined,
    },
    // A pull just opened has no auto-merge and no place in a queue; the shape reads neither else.
    { ...stored, autoMerge: null, queue: null, queueRequired: false },
  );
}
