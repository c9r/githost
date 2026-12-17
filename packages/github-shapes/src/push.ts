// GitHub's `push`, `create` and `delete` webhook payloads and the commits webhook payloads carry,
// from what the engine read of the push (apps/repo's webhooks-body.ts). webhooks.ts adds
// `repository` and `sender`.
import { gitIdentity } from "@githost/lib/git-identity";
import { nodeId } from "./ids.ts";
import {
  commitPerson,
  emailLogin,
  repoApiUrl,
  repoPageUrl,
  type Shaping,
} from "./people.ts";
import { iso } from "./time.ts";
import type { Account } from "./users.ts";

/** A commit's author or committer: `at` in ms since the epoch. */
export interface SignatureFacts {
  readonly name: string;
  readonly email: string;
  readonly at: number;
}

/** The parts of the engine's commit the payloads read. */
export interface CommitFacts {
  readonly oid: string;
  readonly tree: string;
  readonly parents: readonly string[];
  readonly author: SignatureFacts;
  readonly committer: SignatureFacts;
  readonly message: string;
}

/** A changed file, as the engine lists it. */
export interface ChangeFacts {
  readonly path: string;
  /** Set for renamed and copied. */
  readonly oldPath: string | null;
  readonly status: "added" | "deleted" | "modified" | "renamed" | "copied";
}

/** One ref's move, and what the engine read of it. */
export interface PushFacts {
  /** The full name, `refs/heads/main`. */
  readonly ref: string;
  readonly before: string;
  readonly after: string;
  readonly forced: boolean;
  /** Who pushed; null for work done for no one. */
  readonly pusher: number | null;
  /** The commits the push brought, oldest first. */
  readonly commits: readonly CommitFacts[];
  /** The commit the ref is at now; null when it was deleted. */
  readonly head: CommitFacts | null;
  /** What the push changed, which the head commit carries. */
  readonly changes: readonly ChangeFacts[];
}

/** An object id of all zeros: a ref's `old` when it was made, its `new` when it was deleted. */
export const isZeroOid = (oid: unknown): boolean =>
  typeof oid === "string" && /^0+$/.test(oid);

/**
 * The account a commit's email names when it carries the account's id (the address githost writes):
 * payloads name accounts by id alone, so an address with only a login names none here.
 */
function accountOf(s: Shaping, email: string): Account | undefined {
  const id = emailLogin(email, s.origin)?.id;
  return id === undefined ? undefined : s.people(id);
}

/** The login an address was written with: a scoped agent's `/` is a `.` there (gitIdentity). */
const written = (login: string): string =>
  login.toLowerCase().replace(/\//g, ".");

function named(s: Shaping, email: string): Account | undefined {
  const a = accountOf(s, email);
  return a !== undefined &&
    written(a.login) === emailLogin(email, s.origin)?.login
    ? a
    : undefined;
}

function committed(s: Shaping, x: SignatureFacts) {
  const a = named(s, x.email);
  return {
    name: x.name,
    email: x.email,
    date: iso(x.at),
    ...(a === undefined ? {} : { username: a.login }),
  };
}

/** The paths GitHub lists a commit's changes as: a rename is its old path removed, its new added. */
function pathsOf(changes: readonly ChangeFacts[]) {
  const of = (...status: ChangeFacts["status"][]) =>
    changes.filter((c) => status.includes(c.status));
  return {
    added: of("added", "copied", "renamed").map((c) => c.path),
    removed: [
      ...of("deleted").map((c) => c.path),
      ...of("renamed").flatMap((c) => (c.oldPath === null ? [] : [c.oldPath])),
    ],
    modified: of("modified").map((c) => c.path),
  };
}

const text = (message: string): string => message.replace(/\n$/, "");

/** A commit as a run's or a check suite's `head_commit` has it. */
export function headCommitShape(s: Shaping, c: CommitFacts) {
  const who = (x: SignatureFacts) => ({ name: x.name, email: x.email });
  return {
    id: c.oid,
    tree_id: c.tree,
    message: text(c.message),
    timestamp: iso(c.committer.at),
    author: who(c.author),
    committer: who(c.committer),
  };
}

/** A commit as `push` lists it. */
function pushedCommit(
  s: Shaping,
  c: CommitFacts,
  changes: readonly ChangeFacts[],
) {
  return {
    id: c.oid,
    tree_id: c.tree,
    distinct: true,
    message: text(c.message),
    timestamp: iso(c.committer.at),
    url: repoPageUrl(s.origin, s.repo) + "/commit/" + c.oid,
    author: committed(s, c.author),
    committer: committed(s, c.committer),
    ...pathsOf(changes),
  };
}

/** A commit as `status` carries it: the REST commit's fields, without its files. */
export function statusCommitShape(s: Shaping, c: CommitFacts) {
  const api = repoApiUrl(s.origin, s.repo);
  const page = repoPageUrl(s.origin, s.repo) + "/commit/";
  const who = (x: SignatureFacts) => ({
    name: x.name,
    email: x.email,
    date: iso(x.at),
  });
  const person = (x: SignatureFacts) =>
    commitPerson(s.origin, x.email, () => named(s, x.email));
  return {
    sha: c.oid,
    node_id: nodeId("Commit", s.repo, c.oid),
    commit: {
      author: who(c.author),
      committer: who(c.committer),
      message: text(c.message),
      tree: { sha: c.tree, url: api + "/git/trees/" + c.tree },
      url: api + "/git/commits/" + c.oid,
      comment_count: 0,
      // As the REST commit's: githost checks no signatures.
      verification: {
        verified: false,
        reason: "unsigned",
        signature: null,
        payload: null,
        verified_at: null,
      },
    },
    url: api + "/commits/" + c.oid,
    html_url: page + c.oid,
    comments_url: api + "/commits/" + c.oid + "/comments",
    author: person(c.author),
    committer: person(c.committer),
    parents: c.parents.map((p) => ({
      sha: p,
      url: api + "/commits/" + p,
      html_url: page + p,
    })),
  };
}

/** The page that shows what a push brought: the two commits compared, or a new ref's own. */
function comparePage(s: Shaping, p: PushFacts): string {
  const page = repoPageUrl(s.origin, s.repo) + "/compare/";
  if (isZeroOid(p.before))
    return page + p.ref.replace(/^refs\/(heads|tags)\//, "");
  return page + p.before.slice(0, 12) + "..." + p.after.slice(0, 12);
}

/**
 * `push`. The engine lists what the whole push changed, not each commit's share, so the head commit
 * carries every path and the others none: exact for a push of one commit, and for any push, the
 * paths over all its commits are the push's.
 */
export function pushPayload(s: Shaping, p: PushFacts) {
  const { head } = p;
  const pusher = p.pusher === null ? null : s.people(p.pusher);
  return {
    ref: p.ref,
    before: p.before,
    after: p.after,
    created: isZeroOid(p.before),
    deleted: isZeroOid(p.after),
    forced: p.forced,
    base_ref: null,
    compare: comparePage(s, p),
    commits: p.commits.map((c) =>
      pushedCommit(s, c, c.oid === head?.oid ? p.changes : []),
    ),
    head_commit: head === null ? null : pushedCommit(s, head, p.changes),
    pusher:
      pusher === null
        ? { name: "githost" }
        : gitIdentity(pusher.login, pusher.id, s.origin),
  };
}

/** A ref's short name and kind; undefined for one that's neither a branch nor a tag. */
function refParts(
  ref: string,
): { ref: string; ref_type: "branch" | "tag" } | undefined {
  if (ref.startsWith("refs/heads/"))
    return { ref: ref.slice(11), ref_type: "branch" };
  return ref.startsWith("refs/tags/")
    ? { ref: ref.slice(10), ref_type: "tag" }
    : undefined;
}

/** Whether a ref is one GitHub sends `create` and `delete` for: a branch or a tag. */
export const isBranchOrTag = (ref: unknown): boolean =>
  typeof ref === "string" && refParts(ref) !== undefined;

/** `create`: a branch or tag was made. */
export function createPayload(
  ref: string,
  repo: { readonly defaultBranch: string; readonly description: string | null },
) {
  return {
    ...(refParts(ref) ?? { ref, ref_type: "branch" }),
    master_branch: repo.defaultBranch.replace(/^refs\/heads\//, ""),
    description: repo.description,
    pusher_type: "user",
  };
}

/** `delete`: a branch or tag was deleted. */
export const deletePayload = (ref: string) => ({
  ...(refParts(ref) ?? { ref, ref_type: "branch" }),
  pusher_type: "user",
});
