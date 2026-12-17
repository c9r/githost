// Kept tips (docs/api/archived-refs.md): the tip each force push or deletion replaced, kept for the
// restore window, listed and put back. Ours; GitHub has no such route. The Repo object keeps them
// by seq and decides who may read and restore (a restore is a ref update like a push: contents
// write on the ref, protection, the log). A tip's name keeps the gateway's form, with its seq:
// `refs/archive/<ref without refs/>/<yyyymmddThhmmss>Z-<seq>`, so it maps back with no lookup.

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import {
  deleteRef,
  listDeleted,
  listKept,
  listKeptRemovals,
  removeKept,
  restoreKept,
} from "@githost/repo/refs-client";
import {
  askRemoval as askRepoRemoval,
  confirmRemoval as confirmRepoRemoval,
  removalState,
} from "@githost/repo/removal-client";
import type * as Removal from "@githost/repo/removal";
import type * as Refs from "@githost/repo/refs";
import type * as Repo from "@githost/repo/repo";
import { keptName } from "@githost/repo/refs";
import { invalid, text, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { namesOf, notFound } from "./names.ts";
import {
  cursorOf,
  idKeyOf,
  limitOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  archivedRefs: 3,
  removeArchived: 2,
  archivedRemovals: 3,
  restoreArchived: 2,
  deleteGitRef: 2,
  askRemoval: 3,
  removalOf: 3,
  confirmRemoval: 3,
} as const;

export type { Body } from "./body.ts";

const BRANCH_OR_TAG = /^refs\/(heads|tags)\/./;
const NAME = /^refs\/archive\/(.+)\/(\d{8}T\d{6})Z-(\d+)$/;

/** A kept tip's name: its ref, when it was replaced, and its seq (the Repo's own). */
export { keptName };

/** The seq a kept tip's name carries, and its ref; undefined for a name that isn't one. */
export function keptSeq(
  name: string,
): { readonly seq: number; readonly ref: string } | undefined {
  const m = NAME.exec(name);
  const ref = m?.[1];
  const seq = Number(m?.[3]);
  if (ref === undefined || !Number.isSafeInteger(seq) || seq < 1)
    return undefined;
  return { seq, ref: "refs/" + ref };
}

function keptShape(
  origin: string,
  people: (id: number) => Account,
  k: Refs.KeptVal,
) {
  return {
    name: keptName(k),
    ref: k.ref,
    sha: k.oid,
    archived_at: new Date(k.at).toISOString(),
    expires_at: new Date(k.expiresAt).toISOString(),
    reason: k.reason,
    archived_by:
      k.by === null ? null : simpleUser(origin, people(k.by.accountId)),
  };
}

/** What the list takes: one ref's tips, or the deleted refs' latest. */
export interface ArchivedFilter {
  readonly ref?: string | undefined;
  readonly deleted?: boolean | undefined;
}

async function repoNamed(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

/** Who the rows name, an agent's owner too, by id; "ghost" for an account that's gone. One query. */
async function peopleOf(
  deps: Deps,
  rows: readonly { readonly by: Repo.Actor | null }[],
): Promise<(id: number) => Account> {
  const names = await namesOf(
    deps,
    [],
    rows.flatMap((k) =>
      k.by === null
        ? []
        : k.by.ownerId === null
          ? [k.by.accountId]
          : [k.by.accountId, k.by.ownerId],
    ),
  );
  return (id) => names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
}

/**
 * `GET /repos/:owner/:repo/archived-refs/removed`: who removed kept tips before they expired, newest
 * first: the ref and when its tip was replaced (both null when every one was removed), how many, by
 * whom (null: a site administrator) and when. Never a SHA. Calls: as archivedRefs' (3).
 */
export async function archivedRemovals(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
) {
  const limit = limitOf(q);
  const after = idKeyOf(q);
  const d = await repoNamed(deps, owner, name);
  const page = await listKeptRemovals(deps.collab, d.id, {
    before: after === 0 ? undefined : after,
    limit,
  });
  const people = await peopleOf(deps, page.items);
  return {
    items: page.items.map((r) => ({
      id: r.id,
      ref: r.ref,
      archived_at:
        r.replacedAt === null ? null : new Date(r.replacedAt).toISOString(),
      removed: r.removed,
      removed_at: new Date(r.at).toISOString(),
      removed_by:
        r.by === null ? null : simpleUser(deps.origin, people(r.by.accountId)),
    })),
    next: page.next === null ? null : cursorOf("id", page.next),
  };
}

/**
 * `GET /repos/:owner/:repo/archived-refs?ref=` (one ref's kept tips) or `?deleted=1` (each deleted
 * ref's latest, where it hasn't been made again), newest first. Calls: directory repoByName (1),
 * the Repo's GET /refs/kept (1), the names of who replaced them (1).
 */
export async function archivedRefs(
  deps: Deps,
  owner: string,
  name: string,
  f: ArchivedFilter,
  q: PageQuery,
): Promise<Page<ReturnType<typeof keptShape>>> {
  if (f.ref !== undefined && !BRANCH_OR_TAG.test(f.ref))
    throw invalid(
      "ref must be a branch or tag: refs/heads/<branch> or refs/tags/<tag>",
    );
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  const before = after === 0 ? undefined : after;
  const d = await repoNamed(deps, owner, name);
  const page =
    f.deleted === true
      ? await listDeleted(deps.collab, d.id, { before, limit, skip })
      : await listKept(deps.collab, d.id, { ref: f.ref, before, limit, skip });
  const people = await peopleOf(deps, page.items);
  return {
    items: page.items.map((k) => keptShape(deps.origin, people, k)),
    next: page.next === null ? null : cursorOf("id", page.next),
  };
}

/**
 * `POST /repos/:owner/:repo/archived-refs/restore {archive, ref?}`: put a kept tip back at its ref,
 * or at `ref` (a new branch). `{ref, sha}`. Calls: directory repoByName (1), the Repo's restore (1).
 */
export async function restoreArchived(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  const archive = text(b, "archive");
  if (archive === undefined)
    throw invalid("archive must name a kept tip (refs/archive/…)");
  const kept = keptSeq(archive);
  if (kept === undefined) throw notFound();
  const ref = text(b, "ref");
  if (ref !== undefined && !BRANCH_OR_TAG.test(ref))
    throw invalid(
      "ref must be a branch or tag: refs/heads/<branch> or refs/tags/<tag>",
    );
  const d = await repoNamed(deps, owner, name);
  const done = await restoreKept(deps.collab, d.id, kept.seq, {
    ref: ref ?? kept.ref,
    name: archive,
  });
  return { ref: done.ref, sha: done.oid };
}

/**
 * `DELETE /repos/:owner/:repo/archived-refs?archive=` (one kept tip) or `?all=1` (every one): removed
 * for good, by an administrator of the repository. `{removed}`. Which is said, never assumed: a
 * removal can't be undone. Calls: directory repoByName (1), the Repo's DELETE /refs/kept (1).
 */
export async function removeArchived(
  deps: Deps,
  owner: string,
  name: string,
  which: { readonly archive: string | undefined; readonly all: boolean },
) {
  const { archive, all } = which;
  if ((archive !== undefined) === all)
    throw invalid(
      "name one kept tip with ?archive=refs/archive/…, or every one with ?all=1",
    );
  const kept = archive === undefined ? undefined : keptSeq(archive);
  if (archive !== undefined && kept === undefined) throw notFound();
  const d = await repoNamed(deps, owner, name);
  return await removeKept(
    deps.collab,
    d.id,
    archive === undefined || kept === undefined
      ? "all"
      : { seq: kept.seq, name: archive },
  );
}

/** What holds a commit, as a removal's answer shows it: by kind, each with the commit it's at. */
function wireHolder(h: Removal.Holder) {
  switch (h.kind) {
    case "kept":
      return {
        kind: "archived-ref" as const,
        archive: keptName(h),
        ref: h.ref,
        replaced_at: new Date(h.at).toISOString(),
        sha: h.oid,
      };
    case "pull":
      return { kind: "pull" as const, number: h.number, sha: h.oid };
    case "made":
      return { kind: "made-object" as const, type: h.object, sha: h.oid };
  }
}

function wireBlocker(b: Removal.Blocker) {
  switch (b.kind) {
    case "ref":
      return { kind: "ref" as const, ref: b.ref, sha: b.oid };
    case "pull":
      return { kind: "pull" as const, number: b.number, sha: b.oid };
    default:
      return { kind: b.kind, sha: b.oid };
  }
}

/**
 * A removal as the API answers it. `look`: what the look found (`in_the_way` named, the files it
 * brought in and their copies elsewhere); `lets_go`: what confirming lets go of; then who
 * confirmed, the rounds and how many holders they let go of, or why it stopped, was refused or
 * failed. The commit's own id is shown to administrators, who named it.
 */
function wireRemoval(
  deps: Deps,
  r: Removal.State,
  people: (id: number) => Account,
) {
  const base = { id: r.id, state: r.state };
  switch (r.state) {
    case "looking":
      return base;
    case "failed":
      return { ...base, error: r.error };
    case "refused":
      return { ...base, reason: r.reason };
    case "shown":
    case "counting":
    case "ready": {
      const look = {
        in_the_way: r.state === "shown" ? r.inTheWay.map(wireBlocker) : [],
        holding_total: r.look.holding_total,
        broken_total: r.look.broken_total,
        files_total: r.look.files_total,
        files_checked: r.look.files_checked,
        files_unread: r.look.files_unread,
        copies_total: r.look.copies_total,
        copies_unread: r.look.copies_unread,
        copies: r.look.copies.map((c) => ({
          sha: c.id,
          path: c.path,
          held_at: c.root,
        })),
      };
      if (r.state !== "ready") return { ...base, commit: r.commit, look };
      return {
        ...base,
        commit: r.commit,
        look,
        lets_go: {
          total: r.count.holding_total,
          named: r.letsGo.map(wireHolder),
        },
      };
    }
    case "confirmed":
      return {
        ...base,
        commit: r.commit,
        confirmed_by:
          r.confirmedBy === null
            ? null
            : simpleUser(deps.origin, people(r.confirmedBy.accountId)),
        rounds: r.rounds,
        let_go: r.letGo,
      };
    case "stopped":
      return { ...base, commit: r.commit, reason: r.reason, let_go: r.letGo };
    case "clearing":
    case "removing":
    case "gone":
      return {
        ...base,
        commit: r.commit,
        let_go: r.letGo,
        comments_cleared: r.commentsCleared,
        comments_unchecked: r.commentsUnchecked,
      };
    default: {
      const unknown: never = r;
      throw new Error(
        "a removal in no known state: " + JSON.stringify(unknown),
      );
    }
  }
}

/** The removal as the API answers it, with who confirmed it named: one names query at most. */
async function removalAnswer(deps: Deps, r: Removal.State) {
  const people = await peopleOf(
    deps,
    r.state === "confirmed" ? [{ by: r.confirmedBy }] : [],
  );
  return wireRemoval(deps, r, people);
}

/**
 * `POST /repos/:owner/:repo/archived-refs/removals` with `{commit}`: remove a commit for good, by
 * an administrator of the repository. 202 the removal, looking: what's in the way is looked at
 * next. Calls: directory repoByName (1), the Repo's POST (1), names (1 at most).
 */
export async function askRemoval(
  deps: Deps,
  owner: string,
  name: string,
  body: Body,
) {
  const commit = text(body, "commit");
  if (commit === undefined)
    throw invalid("commit is required: the full id of the commit to remove");
  const d = await repoNamed(deps, owner, name);
  return await removalAnswer(
    deps,
    await askRepoRemoval(deps.collab, d.id, commit),
  );
}

/** A removal's id in a path, or 404. */
function removalId(id: string): number {
  const n = Number(id);
  if (!/^[1-9][0-9]{0,15}$/.test(id) || !Number.isSafeInteger(n))
    throw notFound();
  return n;
}

/**
 * `GET /repos/:owner/:repo/archived-refs/removals/:id`: a removal's state, for an administrator of
 * the repository. Calls: directory repoByName (1), the Repo's GET (1), names (1 at most).
 */
export async function removalOf(
  deps: Deps,
  owner: string,
  name: string,
  id: string,
) {
  const n = removalId(id);
  const d = await repoNamed(deps, owner, name);
  return await removalAnswer(deps, await removalState(deps.collab, d.id, n));
}

/**
 * `POST /repos/:owner/:repo/archived-refs/removals/:id/confirm`: an administrator confirms a ready
 * removal, recorded with who. Calls: directory repoByName (1), the Repo's POST (1), names (1).
 */
export async function confirmRemoval(
  deps: Deps,
  owner: string,
  name: string,
  id: string,
) {
  const n = removalId(id);
  const d = await repoNamed(deps, owner, name);
  return await removalAnswer(
    deps,
    await confirmRepoRemoval(deps.collab, d.id, n),
  );
}

/**
 * GitHub's `DELETE /repos/:owner/:repo/git/refs/*ref` (`heads/<branch>` or `tags/<tag>`, as gh's
 * `pr merge --delete-branch` sends it): the Repo deletes it as a push of its deletion would be
 * (contents:write on the ref, protection's allow_deletions), and keeps its tip, so
 * archived-refs/restore undoes it. 422 "Reference does not exist" as GitHub answers, and for the
 * default branch. Calls: directory repoByName (1), the Repo's delete (1).
 */
export async function deleteGitRef(
  deps: Deps,
  owner: string,
  name: string,
  ref: string,
): Promise<void> {
  const full = ref.startsWith("refs/") ? ref : "refs/" + ref;
  const d = await repoNamed(deps, owner, name);
  await deleteRef(deps.collab, d.id, full);
}
