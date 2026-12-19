// Pull requests (docs/api/v3.md): open, list, read, edit and merge them; reviews; line comments
// and replies; and the merge queue (ours: GitHub's is GraphQL's). The Repo object does each on the
// caller's seal and decides who may (its not-found covers a repository the caller can't read);
// rest resolves the names and shapes GitHub's answers.

import {
  repoAndLogins,
  repoByName,
  type DirectoryRepo,
} from "@githost/directory/read";
import { repoPageUrl, type Shaping } from "@githost/github-shapes/people";
import {
  pullShape,
  queueEntryShape,
  reviewCommentShape,
  reviewShape,
  threadShape,
  type ForkNaming,
} from "@githost/github-shapes/pulls";
import type { Team } from "@githost/github-shapes/orgs";
import type { Account } from "@githost/github-shapes/users";
import { bypassWords } from "@githost/repo/merge-bypass";
import {
  mergePull as merge,
  MergeRefusedError,
  readMergeBox,
  updateBranch as updateStored,
} from "@githost/repo/merge-client";
import { branchTip } from "@githost/repo/refs-client";
import { dequeue, enqueue, readQueue } from "@githost/repo/merge-queue-client";
import type * as Merge from "@githost/repo/merge";
import type * as MergeQueue from "@githost/repo/merge-queue";
import {
  commitPulls,
  commentOnLine,
  edit as editStored,
  get as getStored,
  getLineComment,
  getReview as getStoredReview,
  getThread as getStoredThread,
  list as listStored,
  listLineComments,
  listRepoLineComments,
  listReviewLineComments,
  listReviews as listStoredReviews,
  pendingReview,
  open as openPull,
  requestReviewers as requestStored,
  submitReview,
  type WireLineComment,
  type WireReview,
} from "@githost/repo/pulls-client";
import type * as Pulls from "@githost/repo/pulls";
import * as TenantClient from "@githost/repo/tenant";
import { readable as readReadable } from "@githost/repo/reads";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "./deps.ts";
import { count, flag, invalid, oneOf, text, type Body } from "./body.ts";
import {
  namesOf,
  notFound,
  repoAndMentions,
  type MentionsIn,
  type Names,
} from "./names.ts";
import { cursorOf, keyOf, spanOf, type Page, type PageQuery } from "./page.ts";
import { type BodyMedia, RENDER_CALLS, withOneBody } from "./rendered.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listCommitPulls: 6,
  createPull: 7,
  openStoredPull: 4,
  listPulls: 6,
  getPull: 6 + RENDER_CALLS,
  /** getPull's read without rendering its body, for its requested reviewers. */
  requestedReviewers: 6,
  editPull: 5,
  requestReviewers: 6,
  mergePull: 2,
  updateBranch: 2,
  createReview: 3,
  listReviews: 5,
  listReviewComments: 3,
  createReviewComment: 3,
  createReply: 3,
  getReview: 3,
  listReviewCommentsOf: 3,
  listRepoReviewComments: 3,
  getReviewComment: 3,
  getThread: 3,
  isMerged: 2,
  enqueuePull: 3,
  dequeuePull: 2,
  mergeQueue: 3,
} as const;

export type { Body } from "./body.ts";

/** GitHub's `POST /pulls` body, as the client sends it. */
export interface PullCreateBody {
  readonly title?: unknown;
  readonly head?: unknown;
  readonly base?: unknown;
  readonly body?: unknown;
  readonly draft?: unknown;
  readonly maintainer_can_modify?: unknown;
  /** GitHub's `head_repo`: the fork holding the head, `owner/name`, when its name isn't the base's. */
  readonly head_repo?: unknown;
}

/**
 * Where a head is, as GitHub names it: `branch` or `owner:branch` in the repository itself, or
 * `owner:branch` in that owner's fork (named as the base unless `head_repo` says otherwise). Undefined
 * `owner` and `repo`: the base's own repository.
 */
function headOf(
  head: string,
  headRepo: unknown,
  base: DirectoryRepo,
): { readonly ref: string; readonly owner?: string; readonly repo?: string } {
  if (headRepo !== undefined && typeof headRepo !== "string")
    throw invalid("head_repo must be owner/name");
  const colon = head.indexOf(":");
  const ref = colon < 0 ? head : head.slice(colon + 1);
  if (ref === "") throw invalid("head is required");
  if (headRepo !== undefined) {
    const slash = headRepo.indexOf("/");
    if (slash <= 0 || slash === headRepo.length - 1)
      throw invalid("head_repo must be owner/name");
    return {
      ref,
      owner: headRepo.slice(0, slash),
      repo: headRepo.slice(slash + 1),
    };
  }
  if (colon < 0) return { ref };
  const owner = head.slice(0, colon);
  if (owner.toLowerCase() === base.owner.toLowerCase()) return { ref };
  return { ref, owner, repo: base.name };
}

/**
 * The ids a pull's shape names: its author, assignees, reviewers, who merged or closed it, and
 * who it's waiting on (`waiting_on.logins`).
 */
function accountIdsOf(p: Pulls.Stored | Pulls.Val): number[] {
  const i = p.issue;
  const actors = [
    i.author,
    i.closedBy,
    p.merged?.by ?? null,
    ...("autoMerge" in p
      ? [p.autoMerge?.enabledBy ?? null, p.queueEntry?.enqueuer ?? null]
      : []),
  ].flatMap((a) =>
    a === null
      ? []
      : a.ownerId === null
        ? [a.accountId]
        : [a.accountId, a.ownerId],
  );
  return [
    ...actors,
    ...i.assignees,
    ...p.requestedReviewers,
    ...p.waitingOn.accounts,
  ];
}

/**
 * `POST /repos/:owner/:repo/pulls`: a pull request from a branch of this repository, or of a fork
 * in its network (`owner:branch`, `head_repo`): opened (openStoredPull, ≤4), then its names and
 * visibility (seenOf, 2).
 */
export async function createPull(
  deps: Deps,
  owner: string,
  name: string,
  body: PullCreateBody,
) {
  const { d, stored } = await openStoredPull(deps, owner, name, body);
  const seen = await seenOf(deps, d, [stored]);
  // A pull just opened has no auto-merge and no place in a queue; the shape reads neither else.
  return pullOf(deps, d, seen, stored);
}

/**
 * A pull request opened as `POST /repos/:owner/:repo/pulls` asks, as the Repo stored it, unshaped
 * (GraphQL's createPullRequest reads it back itself). Calls: directory repoByName (1); for a fork's
 * head, its row (1) and its tip from its refs (1); the Repo's POST /pulls on the caller's seal (1),
 * which refuses a fork outside the network (422).
 */
export async function openStoredPull(
  deps: Deps,
  owner: string,
  name: string,
  body: PullCreateBody,
): Promise<{ readonly d: DirectoryRepo; readonly stored: Pulls.Stored }> {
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
  const said = typeof body.body === "string" ? body.body : undefined;
  const { repo: d, mentionsIn } = await repoAndMentions(deps, owner, name, [
    said,
  ]);
  const at = headOf(body.head, body.head_repo, d);
  let head: Pulls.Create["head"] = { ref: at.ref, repoId: d.id };
  if (at.owner !== undefined && at.repo !== undefined) {
    // A fork's head: its repository, then its tip from its own refs (the base's object can't read
    // another's). The base's Repo refuses a repository outside its network (422).
    const fork = await repoByName(deps.directory, at.owner, at.repo);
    if (fork === undefined)
      throw invalid("head: no repository " + at.owner + "/" + at.repo);
    if (fork.id !== d.id) {
      // A fork the caller can't read is one they can't open from: 422, as one that doesn't exist,
      // so the answer says no more than that (docs/api/pulls.md).
      const oid = await branchTip(deps.collab, fork.id, at.ref).catch(
        (error: unknown) => {
          if (error instanceof HttpError && error.status === 404)
            throw invalid("head: no repository " + at.owner + "/" + at.repo);
          throw error;
        },
      );
      if (oid === undefined)
        throw invalid(
          "head: no branch " + at.ref + " in " + at.owner + "/" + at.repo,
        );
      head = { ref: at.ref, repoId: fork.id, oid };
    }
  }
  const stored = await openPull(deps.collab, d.id, {
    title: body.title,
    body: said,
    head,
    base: { ref: body.base, repoId: d.id },
    draft: body.draft,
    maintainerCanModify: body.maintainer_can_modify,
    ...mentionsIn(said),
  });
  return { d, stored };
}

/** What pulls' shapes name besides themselves: people and forks, and which repositories read private. */
interface PullsSeen {
  readonly names: Names;
  /** Whether a repository reads as private to the caller: anything not public, or not readable. */
  readonly private: (repoId: number) => boolean;
  /** The requested teams the caller may see, by team id. */
  readonly teams: ReadonlyMap<number, Team>;
}

/** The most team ids one read names: the Tenant's MAX_WHICH. Teams past it on a page go unnamed. */
const MAX_TEAMS_NAMED = 100;

/**
 * The org's teams among `ids`, named by its Tenant on the caller's own seal, so the caller sees the
 * teams the Tenant shows them (an org's teams read only inside it). None to ask, a repository a
 * person owns, an anonymous caller or the Tenant's refusal: none named, and no call for the first
 * three. At most 1 call.
 */
async function teamsSeen(
  deps: Deps,
  d: DirectoryRepo,
  ids: readonly number[],
): Promise<ReadonlyMap<number, Team>> {
  const asked = [...new Set(ids)].slice(0, MAX_TEAMS_NAMED);
  if (
    asked.length === 0 ||
    d.ownerType !== "Organization" ||
    deps.viewer === undefined
  )
    return new Map();
  try {
    const { teams } = await TenantClient.teamsWhich(
      deps.tenant,
      { tenantId: d.ownerId },
      { ids: asked },
    );
    return new Map(
      teams.map((t) => [
        t.teamId,
        { id: t.teamId, slug: t.slug, name: t.name, members: null },
      ]),
    );
  } catch (e) {
    if (e instanceof HttpError && [401, 403, 404].includes(e.status))
      return new Map();
    throw e;
  }
}

/**
 * The names `pulls` take (one directory batch, 1), the visibility of their repository and every
 * fork head (repo's merged `readable` on the caller's seal, 1), and their requested teams' names
 * (teamsSeen, at most 1), in parallel: 3 calls whatever the page holds.
 */
async function seenOf(
  deps: Deps,
  d: DirectoryRepo,
  pulls: readonly Pulls.Stored[],
): Promise<PullsSeen> {
  const forks = pulls.flatMap((p) => forkIdsOf(d, p));
  const [names, found, teams] = await Promise.all([
    namesOf(deps, forks, pulls.flatMap(accountIdsOf)),
    readReadable(deps.reads, {
      names: [],
      ids: [...new Set([d.id, ...forks])],
    }),
    teamsSeen(
      deps,
      d,
      pulls.flatMap((p) => p.requestedTeams),
    ),
  ]);
  const open = new Set(
    found.found.flatMap((f) =>
      f.repo.visibility === "public" ? [f.repo.repoId] : [],
    ),
  );
  return { names, private: (repoId) => !open.has(repoId), teams };
}

/**
 * A pull's shape on its repository's names. A list's row says where it stands in its base's queue,
 * not its group; a stored pull reads as one with none.
 */
function pullOf(
  deps: Deps,
  d: DirectoryRepo,
  seen: PullsSeen,
  p: Pulls.Stored | Pulls.Listed | Pulls.Val,
  gate:
    | (Merge.Gate & { readonly codeOwners?: Merge.Owners | null })
    | null = null,
) {
  const val: Pulls.Val =
    "autoMerge" in p
      ? p
      : {
          ...p,
          autoMerge: null,
          queue: "queue" in p ? p.queue : null,
          queueEntry: null,
          queueRequired: false,
        };
  return pullShape(
    {
      ...shapingOf(deps, d, seen.names),
      private: seen.private(d.id),
      forks: forksOf(seen.names, seen.private),
      teams: {
        org: { id: d.ownerId, login: d.owner },
        named: (id) => seen.teams.get(id),
      },
    },
    val,
    gate,
  );
}

/** The Shaping of one repository's answers, its people from `names`. */
export function shapingOf(deps: Deps, d: DirectoryRepo, names: Names): Shaping {
  return {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
}

/**
 * A head's fork by id, as the directory named it, private as `isPrivate` says; undefined for one it
 * no longer names.
 */
function forksOf(
  names: Names,
  isPrivate: (repoId: number) => boolean,
): (repoId: number) => ForkNaming | undefined {
  return (repoId) => {
    const r = names.repos.get(repoId);
    return r === undefined
      ? undefined
      : {
          id: r.id,
          owner: r.owner,
          name: r.name,
          ownerId: r.ownerId,
          private: isPrivate(repoId),
        };
  };
}

/** The repositories a pull names besides its own: a fork's head. */
const forkIdsOf = (d: DirectoryRepo, p: Pulls.Stored): number[] =>
  p.head.repoId === d.id ? [] : [p.head.repoId];

/** The ids an actor names: the account, and an agent's owner. */
export const actorIds = (a: Pulls.ReviewVal["author"]): number[] =>
  a.ownerId === null ? [a.accountId] : [a.accountId, a.ownerId];

/** A review's or line comment's author, and the agents it asked to look now. */
export const saidIds = (
  v: Pick<Pulls.ReviewVal | Pulls.ReviewCommentVal, "author" | "reach">,
): number[] => [
  ...actorIds(v.author),
  ...(v.reach ?? []).map((m) => m.accountId),
];

/** The repository by name, or 404. 1 call. */
export async function repoNamed(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

/** The filters of `GET /pulls`, as GitHub names them. */
export interface PullFilters {
  readonly state?: string | undefined;
  readonly head?: string | undefined;
  readonly base?: string | undefined;
  readonly sort?: string | undefined;
  readonly direction?: string | undefined;
}

const pick = <T extends string>(
  key: string,
  v: string | undefined,
  values: readonly T[],
): T | undefined => oneOf<T>(v === undefined ? {} : { [key]: v }, key, values);

/**
 * `GET /repos/:owner/:repo/pulls`: a page of pull requests, newest first unless asked; `head` as
 * `branch` or a fork's `owner:branch`. Calls: directory repoByName (1), a fork head's repository
 * (≤1), the Repo's GET /pulls (1), the page's names and visibility (seenOf, 2).
 */
export async function listPulls(
  deps: Deps,
  owner: string,
  name: string,
  f: PullFilters,
  q: PageQuery,
): Promise<Page<ReturnType<typeof pullOf>>> {
  const state = pick("state", f.state, ["open", "closed", "all"] as const);
  const sort = pick("sort", f.sort, ["created", "updated"] as const);
  const direction = pick("direction", f.direction, ["asc", "desc"] as const);
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "pulls");
  const d = await repoNamed(deps, owner, name);
  let head: { readonly repoId: number; readonly ref: string } | undefined;
  if (f.head !== undefined) {
    const at = headOf(f.head, undefined, d);
    if (at.owner === undefined || at.repo === undefined)
      head = { repoId: d.id, ref: at.ref };
    else {
      // A fork's head: its repository by the owner named (1). None there: no pull has it.
      const fork = await repoByName(deps.directory, at.owner, at.repo);
      if (fork === undefined) return { items: [], next: null };
      head = { repoId: fork.id, ref: at.ref };
    }
  }
  const list = await listStored(deps.collab, d.id, {
    state,
    head,
    base: f.base,
    sort,
    direction,
    cursor,
    limit,
    skip,
  });
  const seen = await seenOf(deps, d, list.items);
  return {
    items: list.items.map((p) => pullOf(deps, d, seen, p)),
    next: list.next === null ? null : cursorOf("pulls", list.next),
  };
}

/**
 * `GET /repos/:owner/:repo/commits/:commit_sha/pulls`: the pull requests a commit is in (its head or
 * merged into the base), GitHub's bare array, at most the Repo's page. A branch name reads as its
 * tip. Calls: directory repoByName (1), a branch's tip (≤1), the Repo's (1; pulls:read), the pulls'
 * names and visibility (seenOf, 2).
 */
export async function listCommitPulls(
  deps: Deps,
  owner: string,
  name: string,
  ref: string,
) {
  const d = await repoNamed(deps, owner, name);
  const oid = /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(ref)
    ? ref.toLowerCase()
    : await branchTip(deps.collab, d.id, ref);
  if (oid === undefined) throw invalid("No commit found for SHA: " + ref);
  const { items } = await commitPulls(deps.collab, d.id, oid);
  const seen = await seenOf(deps, d, items);
  return items.map((p) => pullOf(deps, d, seen, p));
}

/**
 * `GET /repos/:owner/:repo/pulls/:number`, with what blocks its merge for this caller (ours:
 * merge_blockers) and GitHub's mergeable_state, from the merge gate. 5 calls.
 */
export async function getPull(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  /** GitHub's `Accept` media: its body as `body_text` or `body_html` too or instead (≤3 calls more). */
  media: BodyMedia = "raw",
) {
  const d = await repoNamed(deps, owner, name);
  const pull = await pullNow(deps, d, number);
  return await withOneBody(deps, d, pull, pull.body, media);
}

/** getPull's answer in a repository already looked up. One call fewer. */
export async function pullNow(deps: Deps, d: DirectoryRepo, number: number) {
  const [p, box] = await Promise.all([
    getStored(deps.collab, d.id, number),
    readMergeBox(deps.collab, d.id, number),
  ]);
  const seen = await seenOf(deps, d, [p]);
  return pullOf(deps, d, seen, p, {
    ...box.gate,
    codeOwners: box.codeOwners,
  });
}

/**
 * `PATCH /repos/:owner/:repo/pulls/:number {title?, body?, state?, base?, maintainer_can_modify?}`.
 * `base` is a branch of this repository; the Repo reads its tip as it writes. 4 calls.
 */
export async function editPull(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const base = text(b, "base");
  const patch: Pulls.Patch = {
    title: text(b, "title"),
    body: text(b, "body"),
    state: oneOf(b, "state", ["open", "closed"] as const),
    maintainerCanModify: flag(b, "maintainer_can_modify"),
  };
  const { repo: d, mentionsIn } = await repoAndMentions(deps, owner, name, [
    patch.body,
  ]);
  const p = await editStored(deps.collab, d.id, number, {
    ...patch,
    ...(base === undefined ? {} : { base: { ref: base, repoId: d.id } }),
    ...mentionsIn(patch.body),
  });
  const seen = await seenOf(deps, d, [p]);
  return pullOf(deps, d, seen, p);
}

/** The most reviewers one request names: GitHub's limit, and the Repo's. */
const MAX_REVIEWERS = 15;

/**
 * `POST /repos/:owner/:repo/pulls/:number/requested_reviewers {reviewers?, team_reviewers?}`
 * (`mode` add) or `DELETE` (remove): the pull request, as GitHub answers both. `reviewers` are
 * logins: people's, and agents' as `owner/name`. `team_reviewers` are the owning org's team slugs
 * (`slug` or `org/slug`), named by the org's Tenant on the caller's own seal, so it decides as it
 * would for them (inside the org, else its refusal). The Repo decides who may ask and who may be
 * asked (collaborators, never the author). 5 calls at most: the repository and logins in one
 * batch, the teams when any are named, the request, the names.
 */
export async function requestReviewers(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
  mode: "add" | "remove",
) {
  const logins = loginList(b["reviewers"], "reviewers");
  const slugs = loginList(b["team_reviewers"], "team_reviewers");
  if (logins.length + slugs.length > MAX_REVIEWERS)
    throw invalid("at most " + MAX_REVIEWERS + " reviewers and teams at once");
  const named = await repoAndLogins(deps.directory, owner, name, logins);
  const d = named.repo;
  if (d === undefined) throw notFound();
  const notCollaborator = (): HttpError =>
    invalid(
      "Reviews may only be requested from collaborators. One or more of the users or teams you specified is not a collaborator of the " +
        d.owner +
        "/" +
        d.name +
        " repository.",
    );
  const ids = logins.map((l) => {
    const k = l.toLowerCase();
    const id = named.accounts.get(k)?.id ?? named.agents.get(k)?.id;
    if (id === undefined) throw notCollaborator();
    return id;
  });
  const teams = await teamIdsOf(deps, d, slugs, notCollaborator);
  const p = await requestStored(
    deps.collab,
    d.id,
    number,
    {
      ...(ids.length > 0 ? { reviewers: [...new Set(ids)] } : {}),
      ...(teams.length > 0 ? { teams: [...new Set(teams)] } : {}),
    },
    mode,
  );
  const seen = await seenOf(deps, d, [p]);
  return pullOf(deps, d, seen, p);
}

/**
 * Team slugs (`slug`, or `org/slug` for the repository's own org) to the org's team ids: one
 * Tenant call on the caller's seal, none when there are none. A repository a person owns has no
 * teams, and a slug the org hasn't is not a collaborator: 422 either way, as GitHub.
 */
async function teamIdsOf(
  deps: Deps,
  d: DirectoryRepo,
  given: readonly string[],
  notCollaborator: () => HttpError,
): Promise<readonly number[]> {
  if (given.length === 0) return [];
  if (d.ownerType !== "Organization") throw notCollaborator();
  const org = d.owner.toLowerCase() + "/";
  const slugs = given.map((s) => {
    const l = s.toLowerCase();
    return l.startsWith(org) ? l.slice(org.length) : l;
  });
  const { teams } = await TenantClient.teamsWhich(
    deps.tenant,
    { tenantId: d.ownerId },
    { slugs: [...new Set(slugs)] },
  );
  const bySlug = new Map(teams.map((t) => [t.slug.toLowerCase(), t.teamId]));
  return slugs.map((s) => {
    const id = bySlug.get(s);
    if (id === undefined) throw notCollaborator();
    return id;
  });
}

/** A list of logins in a body, [] when absent; 422 for anything else. */
function loginList(v: unknown, field: string): readonly string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x !== ""))
    throw invalid(field + " must be a list of logins");
  return v as string[];
}

/**
 * `PUT /repos/:owner/:repo/pulls/:number/merge {merge_method?, sha?, commit_title?,
 * commit_message?}`: GitHub's `{sha, merged, message}`, 200. Refused as not mergeable, 405 with
 * what blocks it (`merge_blockers`, as GET …/pulls/:n shows them) and the conflicting paths
 * (`conflicts`); any other refusal is thrown with its status (409 the head moved). 2 calls.
 */
export async function mergePull(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const method =
    oneOf(b, "merge_method", ["merge", "squash", "rebase"] as const) ?? "merge";
  const d = await repoNamed(deps, owner, name);
  let done: Merge.Done;
  try {
    done = await merge(deps.collab, d.id, number, {
      method,
      sha: text(b, "sha"),
      commitTitle: text(b, "commit_title"),
      commitMessage: text(b, "commit_message"),
    });
  } catch (error) {
    if (!(error instanceof MergeRefusedError)) throw error;
    return {
      status: error.status,
      body: {
        message: error.message,
        merge_blockers: error.blockers.map((x) => ({
          rule: x.rule,
          reason: x.reason,
          hint: x.hint,
          scope: x.scope,
        })),
        ...(error.conflicts === undefined
          ? {}
          : { conflicts: error.conflicts }),
      },
    };
  }
  return {
    status: 200,
    body: {
      sha: done.oid,
      merged: done.merged,
      message:
        "Pull Request successfully merged" +
        (done.bypass === null ? "" : ", " + bypassWords(done.bypass)),
      // Ours: what of the base's rule the merger skipped, as the timeline's merge says it.
      bypass: done.bypass,
    },
  };
}

/**
 * `PUT /repos/:owner/:repo/pulls/:number/update-branch {expected_head_sha?, update_method?}`: the
 * base's latest commits merged into the head branch, GitHub's 202 `{message, url}`. `update_method`
 * (`merge` or `rebase`) is ours; GitHub takes it only in GraphQL. It's done when this answers. 2 calls.
 */
export async function updateBranch(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const method = oneOf(b, "update_method", ["merge", "rebase"] as const);
  const expected = text(b, "expected_head_sha");
  const d = await repoNamed(deps, owner, name);
  await updateStored(deps.collab, d.id, number, {
    method: method ?? "merge",
    expected,
  });
  return {
    message: "Updating pull request branch.",
    url: `${repoPageUrl(deps.origin, d)}/pull/${String(number)}`,
  };
}

/** A line comment as GitHub's review and comment bodies give it. `field` names it in a refusal. */
export function lineCommentOf(c: unknown, field: string): WireLineComment {
  if (typeof c !== "object" || c === null || Array.isArray(c))
    throw invalid(field + " must be an object");
  const b: Body = { ...c };
  if (b["position"] !== undefined)
    throw invalid(field + ": position is retired; give line and side");
  const path = text(b, "path");
  const body = text(b, "body");
  const line = count(b, "line");
  if (path === undefined || path === "")
    throw invalid(field + ".path is required");
  if (body === undefined) throw invalid(field + ".body is required");
  if (line === undefined) throw invalid(field + ".line is required");
  const sides = ["LEFT", "RIGHT"] as const;
  return {
    path,
    body,
    line,
    side: oneOf(b, "side", sides),
    startLine: count(b, "start_line"),
    startSide: oneOf(b, "start_side", sides),
    // The head the commenter read: the Repo refuses the comment once that has moved (409), rather
    // than put it on a line that may say something else.
    commitOid: text(b, "commit_id"),
    inReplyTo: count(b, "in_reply_to"),
  };
}

/**
 * `POST /repos/:owner/:repo/pulls/:number/reviews {event?, body?, commit_id?, comments?}`: a
 * review, submitted with an event, else left pending. 3 calls.
 */
export async function createReview(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const raw = b["comments"];
  if (raw !== undefined && raw !== null && !Array.isArray(raw))
    throw invalid("comments must be a list");
  const comments = (Array.isArray(raw) ? raw : []).map((c: unknown, i) =>
    lineCommentOf(c, "comments[" + String(i) + "]"),
  );
  const body = text(b, "body");
  const event = oneOf(b, "event", [
    "APPROVE",
    "REQUEST_CHANGES",
    "COMMENT",
    "PENDING",
  ] as const);
  const pending = event === undefined || event === "PENDING";
  const { repo: d, mentionsIn } = await repoAndMentions(deps, owner, name, [
    body,
    ...comments.map((c) => c.body),
  ]);
  // A pending one tells nobody until it's submitted: the Repo refuses mentions.
  const told: MentionsIn = pending ? () => ({}) : mentionsIn;
  // GitHub leaves the event out for a pending review; its name is taken too.
  const review: WireReview = {
    event: pending ? undefined : event,
    body,
    commitOid: text(b, "commit_id"),
    comments:
      comments.length === 0
        ? undefined
        : comments.map((c) => ({ ...c, ...told(c.body) })),
    ...told(body),
  };
  const v = await submitReview(deps.collab, d.id, number, review);
  const names = await namesOf(deps, [], saidIds(v));
  return reviewShape(shapingOf(deps, d, names), v);
}

/** The key of the page that holds only the caller's pending review, when the one before was full. */
const PENDING_KEY = "pending";

/** The caller's own pending review on a pull, or undefined: none for a stranger, with no call. */
async function ownPendingReview(
  deps: Deps,
  d: DirectoryRepo,
  number: number,
): Promise<Pulls.ReviewVal | undefined> {
  if (deps.viewer === undefined) return undefined;
  try {
    return (await pendingReview(deps.collab, d.id, number)).review;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

/**
 * `GET /repos/:owner/:repo/pulls/:number/reviews`: a page of submitted reviews, oldest first, and
 * last of all the caller's own pending one. 5 calls at most: the pending one is asked for only once
 * the submitted ones have ended, and the review before a numbered page only when it has none.
 */
export async function listReviews(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  q: PageQuery,
): Promise<Page<ReturnType<typeof reviewShape>>> {
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "pulls");
  const d = await repoNamed(deps, owner, name);
  const page =
    cursor === PENDING_KEY
      ? { items: [], next: null }
      : await listStoredReviews(deps.collab, d.id, number, {
          cursor,
          limit,
          skip,
        });
  // Past every submitted review, the pending one is this numbered page's only when the page before
  // it was full, so it's listed once: that page's last review is asked for.
  const [pending, before] =
    page.next === null
      ? await Promise.all([
          ownPendingReview(deps, d, number),
          skip > 0 && page.items.length === 0
            ? listStoredReviews(deps.collab, d.id, number, {
                limit: 1,
                skip: skip - 1,
              })
            : undefined,
        ])
      : [undefined, undefined];
  const mine = before?.items.length === 0 ? undefined : pending;
  // A full page leaves it for one of its own, so no page is longer than asked.
  const fits = page.items.length < limit;
  const items = mine !== undefined && fits ? [...page.items, mine] : page.items;
  const next = mine !== undefined && !fits ? PENDING_KEY : page.next;
  const names = await namesOf(
    deps,
    [],
    items.flatMap((v) => saidIds(v)),
  );
  const s = shapingOf(deps, d, names);
  return {
    items: items.map((v) => reviewShape(s, v)),
    next: next === null ? null : cursorOf("pulls", next),
  };
}

/** `GET /repos/:owner/:repo/pulls/:number/comments`: a page of line comments, oldest first. 3 calls. */
export async function listReviewComments(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  q: PageQuery,
): Promise<Page<ReturnType<typeof reviewCommentShape>>> {
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "pulls");
  const d = await repoNamed(deps, owner, name);
  const page = await listLineComments(deps.collab, d.id, number, {
    cursor,
    limit,
    skip,
  });
  const names = await namesOf(
    deps,
    [],
    page.items.flatMap((m) => saidIds(m)),
  );
  const s = shapingOf(deps, d, names);
  return {
    items: page.items.map((m) => reviewCommentShape(s, m)),
    next: page.next === null ? null : cursorOf("pulls", page.next),
  };
}

/**
 * `POST /repos/:owner/:repo/pulls/:number/comments {body, path, line, side?, start_line?,
 * start_side?, commit_id?, in_reply_to?}`: a line comment outside a review, or a reply. 3 calls.
 */
export async function createReviewComment(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const reply = count(b, "in_reply_to");
  const comment =
    reply === undefined ? lineCommentOf(b, "comment") : replyOf(b, reply);
  return await commentAs(deps, owner, name, number, comment);
}

/** A reply: its body, and the comment it answers; Repo puts it on that comment's line. */
export function replyOf(b: Body, inReplyTo: number): WireLineComment {
  const body = text(b, "body");
  if (body === undefined) throw invalid("body is required");
  return { path: "", line: 1, body, inReplyTo };
}

/**
 * `POST /repos/:owner/:repo/pulls/:number/comments/:comment_id/replies {body}`: a reply in the
 * comment's thread. 3 calls.
 */
export async function createReply(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  commentId: number,
  b: Body,
) {
  return await commentAs(deps, owner, name, number, replyOf(b, commentId));
}

async function commentAs(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  comment: WireLineComment,
) {
  const { repo: d, mentionsIn } = await repoAndMentions(deps, owner, name, [
    comment.body,
  ]);
  const m = await commentOnLine(deps.collab, d.id, number, {
    ...comment,
    ...mentionsIn(comment.body),
  });
  const names = await namesOf(deps, [], saidIds(m));
  return reviewCommentShape(shapingOf(deps, d, names), m);
}

/** `GET /repos/:owner/:repo/pulls/:number/reviews/:id`: a submitted review, or the caller's own pending one. 3 calls. */
export async function getReview(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  reviewId: number,
) {
  const d = await repoNamed(deps, owner, name);
  const v = await getStoredReview(deps.collab, d.id, number, reviewId);
  const names = await namesOf(deps, [], saidIds(v));
  return reviewShape(shapingOf(deps, d, names), v);
}

/** A page of line comments, shaped on the repository's names: 1 call for the names. */
async function commentPage(
  deps: Deps,
  d: DirectoryRepo,
  page: {
    readonly items: readonly Pulls.ReviewCommentVal[];
    readonly next: string | null;
  },
): Promise<Page<ReturnType<typeof reviewCommentShape>>> {
  const names = await namesOf(
    deps,
    [],
    page.items.flatMap((m) => saidIds(m)),
  );
  const s = shapingOf(deps, d, names);
  return {
    items: page.items.map((m) => reviewCommentShape(s, m)),
    next: page.next === null ? null : cursorOf("pulls", page.next),
  };
}

/** `GET /repos/:owner/:repo/pulls/:number/reviews/:id/comments`: a review's line comments, oldest first. 3 calls. */
export async function listReviewCommentsOf(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  reviewId: number,
  q: PageQuery,
): Promise<Page<ReturnType<typeof reviewCommentShape>>> {
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "pulls");
  const d = await repoNamed(deps, owner, name);
  const page = await listReviewLineComments(
    deps.collab,
    d.id,
    number,
    reviewId,
    {
      cursor,
      limit,
      skip,
    },
  );
  return await commentPage(deps, d, page);
}

/** `GET /repos/:owner/:repo/pulls/comments`: every pull's line comments, oldest first. 3 calls. */
export async function listRepoReviewComments(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof reviewCommentShape>>> {
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "pulls");
  const d = await repoNamed(deps, owner, name);
  const page = await listRepoLineComments(deps.collab, d.id, {
    cursor,
    limit,
    skip,
  });
  return await commentPage(deps, d, page);
}

/** `GET /repos/:owner/:repo/pulls/comments/:id`. 3 calls. */
export async function getReviewComment(
  deps: Deps,
  owner: string,
  name: string,
  commentId: number,
) {
  const d = await repoNamed(deps, owner, name);
  const m = await getLineComment(deps.collab, d.id, commentId);
  const names = await namesOf(deps, [], saidIds(m));
  return reviewCommentShape(shapingOf(deps, d, names), m);
}

/** `GET /repos/:owner/:repo/pulls/:number/threads/:id` (ours, as main's): one review thread. 3 calls. */
export async function getThread(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  threadId: number,
) {
  const d = await repoNamed(deps, owner, name);
  const t = await getStoredThread(deps.collab, d.id, number, threadId);
  const [thread] = await threadsOf(deps, d, [t]);
  if (thread === undefined) throw notFound();
  return thread;
}

/** Threads shaped on the names of everyone in them: 1 call. */
export async function threadsOf(
  deps: Deps,
  d: DirectoryRepo,
  threads: readonly Pulls.ReviewThreadVal[],
) {
  const names = await namesOf(
    deps,
    [],
    threads.flatMap((t) => [
      ...t.comments.flatMap((m) => saidIds(m)),
      ...(t.resolved === null ? [] : actorIds(t.resolved.by)),
    ]),
  );
  const s = shapingOf(deps, d, names);
  return threads.map((t) => threadShape(s, t));
}

/** `GET /repos/:owner/:repo/pulls/:number/merge`: whether it's merged (GitHub's 204 or 404). 2 calls. */
export async function isMerged(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
): Promise<boolean> {
  const d = await repoNamed(deps, owner, name);
  const p = await getStored(deps.collab, d.id, number);
  return p.merged !== null;
}

/**
 * `PUT /repos/:owner/:repo/pulls/:number/queue {expected_head_sha?, jump?}`: the pull into its
 * base's merge queue. Ours: GitHub's merge queue is GraphQL's enqueuePullRequest. 3 calls.
 */
export async function enqueuePull(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const ask: MergeQueue.Enqueue = {
    expectedHead: text(b, "expected_head_sha"),
    jump: flag(b, "jump"),
  };
  const d = await repoNamed(deps, owner, name);
  const e = await enqueue(deps.collab, d.id, number, ask);
  const names = await namesOf(deps, [], actorIds(e.enqueuer));
  return queueEntryShape(shapingOf(deps, d, names), e);
}

/**
 * `DELETE /repos/:owner/:repo/pulls/:number/queue`: out of its base's merge queue, or nothing when
 * it isn't in one. The Repo lets its enqueuer, its author and whoever could merge it. 2 calls.
 */
export async function dequeuePull(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
): Promise<void> {
  const d = await repoNamed(deps, owner, name);
  await dequeue(deps.collab, d.id, number);
}

/** `GET /repos/:owner/:repo/merge-queue?branch=`: a base's queue and its configuration. 3 calls. */
export async function mergeQueue(
  deps: Deps,
  owner: string,
  name: string,
  branch: string,
) {
  if (branch === "") throw invalid("branch is required");
  const d = await repoNamed(deps, owner, name);
  const q = await readQueue(deps.collab, d.id, branch);
  const names = await namesOf(
    deps,
    [],
    q.entries.flatMap((e) => actorIds(e.enqueuer)),
  );
  const s = shapingOf(deps, d, names);
  return {
    branch: q.base.replace(/^refs\/heads\//, ""),
    configuration: q.configuration,
    entries: q.entries.map((e) => queueEntryShape(s, e)),
  };
}
