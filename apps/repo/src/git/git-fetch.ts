// A fetch's plan, in the repository's RepoDomain (system-design.md's clone table): authorize the
// read, then choose how it's served, and grant the engine exactly that. RepoService carries it out;
// no byte of the fetch passes through here. Ported from the gateway's git.ts upload-pack and
// Repo.fetchState:
// - a full clone of a few stored packs with no duplicates streams them back to back (planClone);
// - an incremental fetch from a complete client streams the newest packs when its haves cover
//   their bottoms (planStream);
// - anything else (shallow, a filter, depth, too many packs, a fork pull's run, a want that's no
//   ref's, kept tip's or pull request's) is the engine's upload-pack, which serves a want by id only
//   when something in the repository reaches it (packs/readable-ops.ts);
// - a want that's a fork pull's head (advertised as refs/pull/<n>/head, git-sql.ts) is the engine's
//   too, with that head's packs lent for the call, as a fork pull's read is (forks.md, fork reads):
//   this repository's own packs lack the fork's commits.
import type { GrantScope, UploadPackHead } from "@githost/engine/contract";
import type { FetchHead } from "../packs/packs.ts";
import * as CoverOps from "../packs/cover-ops.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { objectsOf, planClone, planStream } from "../packs/plan.ts";
import type * as Repo from "../repo/repo.ts";
import {
  JOB_GRANT_MS,
  REQUEST_GRANT_MS,
  mintPacksGrant,
} from "../repo/mint.ts";
import { readableFor } from "../packs/readable-ops.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import { HttpError } from "@githost/lib/http-error";
import * as RefsSql from "../refs/refs-sql.ts";
import { resolveDeepenNot } from "./deepen-not.ts";
import * as GitSql from "./git-sql.ts";
import type { FetchPlan, FetchWait } from "./git.ts";

/** What the stream lines say when no shallow history is involved (streams never are). */
const NO_SHALLOW = { shallow: [], unshallow: [] };

/**
 * Fork pull heads one fetch borrows at most, each a loan from its head repository (1 subrequest): a
 * mirror of a repository with more open fork pulls than this fetches them in rounds.
 */
const MAX_LENT = 8;

/**
 * The keys a fetch of `wants` borrows for the fork pull heads among them: each head's loan, ≤
 * MAX_LENT calls. A head that lends nothing now (its author can't read it any longer) lends nothing
 * here either: the engine serves what this repository holds of it, or says it has no such commit.
 * Git's refusal, as its ERR line, past MAX_LENT.
 */
async function lentFor(
  context: Repo.Context,
  wants: readonly string[],
): Promise<readonly string[] | { error: string }> {
  if (wants.length === 0) return [];
  const heads = GitSql.selectForkHeads(
    context.sql,
    context.entity.repoId,
    wants,
    MAX_LENT + 1,
  );
  if (heads.length > MAX_LENT)
    return {
      error: `githost: a fetch borrows the heads of at most ${String(MAX_LENT)} pull requests from forks; fetch fewer refs/pull/*/head at a time`,
    };
  const keys = new Set<string>();
  for (const h of heads) {
    try {
      for (const k of await ForksOps.borrowedFor(context, h.number))
        keys.add(k);
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 422)) throw error;
    }
  }
  return [...keys];
}

/**
 * The plan for an authorized read of this repository. `for`: the principal the fetch serves (null
 * for a signed-out reader), named in the grant. `borrowed`: a fork head's keys, lent for its pull's
 * own run (ci-checkout.ts): the engine then serves exactly what the wants reach. Stored packs never
 * do: this repository's lack the fork's commit, and the fork's hold more than it. Without them and
 * with `lends` (any fetch but a CI job's), a want that's a fork pull's head borrows its head's
 * (lentFor), and every other want is checked.
 */
async function planFetch(
  context: Repo.Context,
  head: FetchHead,
  forId: number | null,
  borrowed: readonly string[] = [],
  canWait = false,
  lends = false,
): Promise<FetchPlan | FetchWait> {
  const { sql } = context;
  const packs = PacksSql.select(sql);
  const lent =
    borrowed.length === 0 && lends ? await lentFor(context, head.wants) : [];
  if ("error" in lent) return lent;
  const keys = borrowed.length === 0 ? lent : borrowed;
  // Wants by id: checked by the engine, which only its upload-pack does. A fork pull's run asks for
  // its head, which ci-checkout.ts checked against the run.
  const readable =
    borrowed.length === 0 ? readableFor(context, head.wants) : undefined;
  const complete =
    readable === undefined &&
    head.shallow.length === 0 &&
    head.deepen === null &&
    head.deepenSince === null &&
    head.deepenNot.length === 0 &&
    head.filter === null &&
    keys.length === 0;
  const grant = () => grantFor(context, "fetch", forId, packs, keys);

  // A full clone never needs delta search: the stored packs back to back. A clone wants every ref,
  // so include-tag adds nothing the stream lacks.
  if (complete && head.done && head.haves.length === 0) {
    const clone = planClone(packs);
    if (clone !== undefined) {
      const keys = clone.packs.map((p) => p.key);
      return {
        stream: { acks: [], ready: true, shallowInfo: NO_SHALLOW },
        concat: {
          ...(await grant()),
          packs: keys,
          objects: objectsOf(clone.packs),
        },
        bytes: CoverOps.concatBytes(clone.packs.map((p) => p.bytes)),
      };
    }
    // Else the cover, one stored pack of what the advertised refs reach, and the packs listed since
    // (cover-ops.ts): never a pack the engine builds for this clone alone.
    const now = Date.now();
    const c = context.storage.transactionSync(() =>
      CoverOps.covered(sql, packs, head.wants, now),
    );
    if (c !== undefined)
      return {
        stream: { acks: [], ready: true, shallowInfo: NO_SHALLOW },
        ...(await CoverOps.concatOf(context, forId, packs, c)),
      };
    // None: one is asked for, so the clones after this one stream it. A caller that takes lines
    // waits for it, told how it goes; any other has the engine build this one, as before.
    const jobId = CoverOps.ask(context, now);
    if (jobId !== undefined && canWait)
      return {
        wait: {
          jobId,
          stream: { acks: [], ready: true, shallowInfo: NO_SHALLOW },
        },
      };
  }

  // An incremental fetch whose haves cover the newest packs' bottoms. A round before `done` can
  // only say "ready" about a have it acknowledges, and v0 needs multi_ack_detailed to say it.
  const v2 = head.protocol === 2;
  if (
    complete &&
    head.wants.length > 0 &&
    head.haves.length > 0 &&
    (v2 || head.done || head.caps.includes("multi_ack_detailed"))
  ) {
    const stream = planStream(packs, head.wants, head.haves);
    if (stream !== undefined && (head.done || stream.common.length > 0)) {
      const keys = stream.packs.map((p) => p.key);
      const pack = v2 || head.done;
      return {
        stream: {
          acks: [...stream.common],
          ready: true,
          shallowInfo: NO_SHALLOW,
        },
        concat: pack
          ? {
              ...(await grant()),
              packs: keys,
              objects: objectsOf(stream.packs),
            }
          : null,
        ...(pack
          ? { bytes: CoverOps.concatBytes(stream.packs.map((p) => p.bytes)) }
          : {}),
      };
    }
  }

  // git's own refusal, as its ERR line.
  const deepenNot = resolveDeepenNot(
    head.deepenNot,
    (name) =>
      RefsSql.select(
        sql,
        name === "HEAD" ? "refs/heads/" + context.entity.defaultBranch : name,
      )?.oid,
  );
  if ("error" in deepenNot) return { error: deepenNot.error };
  const engine: UploadPackHead = {
    ...(await grant()),
    tags: GitSql.selectTags(sql).map((t) => t.oid + ":" + t.peeled),
    deepenNot: deepenNot.oids,
    protocol: head.protocol,
    ...(readable === undefined ? {} : { readable }),
  };
  return { engine };
}

/**
 * A grant over the live packs, and `borrowed`, a fork pull head's lent keys: the prefixes to read, its live packs (the engine serves from all of
 * them; a concat names its subset beside), and the forget list every grant carries. A fetch or a
 * code read writes nothing; a push (a merge's pack) writes the repository's own prefix, as does a
 * Container job (a repack's output), whose grant lives for the job (JOB_GRANT_MS).
 */
async function grantFor(
  context: Repo.Context,
  purpose: "fetch" | "code" | "push" | "job",
  forId: number | null,
  packs: readonly PacksSql.Val[],
  borrowed: readonly string[] = [],
): Promise<{ grant: string; scope: GrantScope }> {
  const repo = storageKey(context.entity.repoId);
  const own = packs.map((p) => p.key);
  // A fork pull's read: the head's live keys after this repository's own (forks.md, fork reads).
  const keys = [...own, ...borrowed.filter((k) => !own.includes(k))];
  // Only the reclaim list's keys, and never a live one: the engine retires what `forget` names.
  const live = new Set(keys);
  const scope: GrantScope = {
    read: readPrefixes(keys, repo),
    keys,
    forget: PacksSql.selectForget(context.sql).filter((k) => !live.has(k)),
  };
  const grant = await mintPacksGrant(context.env.SERVICE_KEYS, {
    purpose,
    for: forId,
    repo,
    write: purpose === "push" || purpose === "job" ? repo : null,
    scope,
    rid: crypto.randomUUID(),
    ttlMs: purpose === "job" ? JOB_GRANT_MS : REQUEST_GRANT_MS,
  });
  return { grant, scope };
}

/**
 * The prefixes a grant reads (the engine's egress takes one path segment each): every prefix the
 * live keys sit under (a fork's borrowed packs live under their ancestor's), then the repository's
 * own, in that order and once each, so the digest is stable (the gateway's readsNamed).
 */
function readPrefixes(keys: readonly string[], repo: string): string[] {
  const prefixes = keys.map((k) => k.slice(0, Math.max(0, k.indexOf("/"))));
  return [...new Set([...prefixes.filter((p) => p !== ""), repo])];
}

/** A repository's storage key: its R2 prefix and its EngineDomain's name. */
function storageKey(repoId: number): string {
  return "r" + String(repoId);
}

export { grantFor, planFetch, readPrefixes, storageKey };
