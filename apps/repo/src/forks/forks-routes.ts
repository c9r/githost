// The forks aspect's routes (forks.md). Object routes are within the Repo DO: the parent's snapshot
// and refs page (repo's own calls) and its list. The service route is RepoService's create.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front creating for its caller, on the caller's seal (RepoService passes it on to the parent). */
const CREATE = service(["api", "mcp", "web"], "create");
/** repo's own call to a parent, for a fork's copy step. */
const FORK = service(["repo"], "fork");
const COLLAB = service(FRONTS, "collab");

const FORKS_ROUTES: readonly Route[] = [
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/snapshot",
    accepts: [CREATE],
    subrequests: 1,
    summary:
      "In the parent, for RepoService's create: the caller may read it (can()); joins the network, records the fork and repo.forked, answers {networkId, parentId, defaultBranch, description, visibility, refs, after, packs}: the first 1000 heads and tags (or the default branch alone), the live packs, and the visibility the fork takes. 409 over 1000 live packs.",
  },
  {
    aspect: "forks",
    method: "GET",
    path: "/forks/refs",
    accepts: [FORK],
    subrequests: 0,
    summary:
      "In the parent, for a fork's copy step (?fork=<id>&after=<ref>&visibility=<the fork's>): ≤ 1000 refs after `after` (heads and tags kept), the last name looked at (null: no more), and the live packs. 404 for a repository it never forked; 403 when the fork is more widely read than this repository now (made private mid-copy).",
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/lend",
    accepts: [FORK],
    subrequests: 2,
    summary:
      "In a pull's head repository (or a fork's parent), for the other's read ({base, networkId, visibility, reader, track?, ref?} → {keys, tip?, packs?}): its live pack keys, for one grant over both (forks.md, fork reads). 403 when it isn't in that network; 422 when the borrower's visibility is wider than its own (a loan never shows objects to more readers). Checked on every loan, never cached, and only while `reader` (merge-upstream's caller, or a pull's author) reads it here: can() for them, the Tenant's role 1 and an agent's home grant 1; 403 `unreadable` otherwise. `track`: a branch the base opens a pull from; its pushes then tell the base (forks/sync-outgoing). `ref`: a branch whose tip it answers, with its packs whole (merge-upstream).",
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/readers",
    accepts: [FORK],
    subrequests: 1,
    summary:
      "In a pull's head repository, for a base following its push ({readers: [{accountId, ownerId}] ≤ 64, branch?} → {readers, tip?}): those who read it here now, and `branch`'s tip here now (null: gone), so the base never follows a push its branch has since moved past. Everyone for a public repository; the owner and the owner's agents; else the Tenant's roles 1. A pull follows its head only while its author reads it (hardening M1).",
  },
  {
    aspect: "forks",
    method: "GET",
    path: "/forks/upstream",
    accepts: [anonymous, principal, COLLAB],
    subrequests: 4,
    // can()'s roles and grants, the network row, the branch's ref, and the grant's live packs
    // (kept few by repacking): nothing written.
    rows: { read: 30, written: 0 },
    summary:
      "In a fork (?branch= → {parentId, branch, counts: {ahead, behind} | null}): how the branch stands against its parent's. can(contents:read) ≤2, the parent's loan of its keys and tip 1 (only while the caller reads the parent), the engine's compare 1 (none when the tips are the same). `counts` null where the caller can't read the parent or is signed out, or either has no such branch; 422 not a fork.",
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/merge-upstream",
    accepts: [principal, COLLAB],
    subrequests: 11,
    summary:
      "In a fork ({branch} → {mergeType, branch, parentId}), GitHub's merge-upstream: bring the branch up to its parent's. can(contents:write on the branch) ≤2, the parent's loan of its keys and tip 1 (only while the caller reads the parent), the ledger's borrow of packs not listed yet 1, a path-limited writer's dry run of the change's paths ≤1 (and for a branch it creates, where that leaves the default branch 1), the payer's reserve 1, the engine's merge 1, the push hooks' ≤3. A branch that requires linear history takes no merge commit (409). \"none\" when it has them, \"fast-forward\" when it moved or was created there (the fork had no such branch), \"merge\" when it had diverged and a merge commit joins them; 409 on conflicts (nothing changes) or a branch that moved meanwhile, 422 not a fork or no such branch upstream.",
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/synchronized",
    accepts: [FORK],
    subrequests: 0,
    summary:
      "In a base, from a head repository whose branch moved ({head, ref, before, after, forced, act} → {open}): its open pulls from that branch follow it in one queued forks/follow, each while its author still reads the head (hardening M1), as a push here would move them (the outdate and the compute queued). `open` 0 tells the head to forget this base.",
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/head-gone",
    accepts: [FORK],
    subrequests: 0,
    summary:
      "In a base, from a head repository that was deleted, or restored ({head, live, seq, packs, by} → {marked, more}; `by`, who did it, is named on each pull's head_ref_deleted or head_ref_restored; `seq` is its own event that did it, and one older than the last heard changes nothing). Its pulls are marked head-gone (pulls.head_deleted) or cleared (pulls.head_restored), ≤ 100 a call; `more` asks the head to call again. Once a deleted one's last pull is marked, forks/adopt borrows `packs` in the ledger, stores, a pull a step, only what each head reaches beyond this repository and within a copy's limits, then releases them: none is listed here. A restored one's pulls ask for a copy of what isn't stored.",
  },
  {
    aspect: "forks",
    method: "GET",
    path: "/forks",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 1,
    summary:
      "The direct forks the caller may see (public, or its own), newest first: ?per_page (≤ 100), ?cursor from the last page's `next`. Keyset on (created_at, repo id). allows(contents:read).",
  },
];

const FORKS_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "forks",
    method: "POST",
    path: "/forks",
    accepts: [CREATE],
    subrequests: 6,
    summary:
      "Fork ({parent: {id}, owner: {id}, name, defaultBranchOnly?} → 202 {repoId, name, owner, parentId, networkId}, with its parent's visibility): D1 claims the name, the payer's Tenant reserves the slot, the parent snapshots (on the caller's seal), the network's ledger borrows its packs, the fork's RepoDomain constructs with them, D1 settles. The refs past the first 1000 copy by themselves. 422 name taken, 403 another's account or over the limit, 404 no such owner or parent.",
  },
];

export { FORK, FORKS_ROUTES, FORKS_SERVICE_ROUTES };
