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
import {
  LARGEST_ENGINE_DISK,
  type GrantScope,
  type UploadPackHead,
} from "@githost/engine/contract";
import type { FetchHead } from "../packs/packs.ts";
import * as CoverOps from "../packs/cover-ops.ts";
import * as ForksSql from "../forks/forks-sql.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import {
  cloneDeclined,
  objectsOf,
  planStream,
  reheadDeclined,
} from "../packs/plan.ts";
import type * as Repo from "../repo/repo.ts";
import {
  JOB_GRANT_MS,
  REQUEST_GRANT_MS,
  mintPacksGrant,
} from "../repo/mint.ts";
import { packsFor, readableFor } from "../packs/readable-ops.ts";
import { FOLLOW_CAP_MS } from "@githost/engine/flights";
import * as ForksOps from "../forks/forks-ops.ts";
import { HttpError } from "@githost/lib/http-error";
import * as RefsSql from "../refs/refs-sql.ts";
import { resolveDeepenNot } from "./deepen-not.ts";
import * as GitSql from "./git-sql.ts";
import type { EngineCall, FetchPlan, FetchWait } from "./git.ts";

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
      for (const k of await ForksOps.borrowedFor(context, h.number, [h.oid]))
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
  // What the engine fills before it answers: not the hidden packs unless the wants may need one,
  // or the client's shallow commits do (a deepen walks from them, and one made before a rewrite may
  // now be only in a hidden pack).
  const grant = (purpose: "fetch" | "follow" = "fetch") =>
    grantFor(
      context,
      purpose,
      forId,
      packsFor(context, [...head.wants, ...head.shallow], packs),
      keys,
    );

  // The engine's build of this fetch's pack: its plan, or a clone's tail's fallback.
  const engineCall = async (oids: string[]): Promise<EngineCall> => {
    const engine: UploadPackHead = {
      ...(await grant()),
      tags: GitSql.selectTags(sql).map((t) => t.oid + ":" + t.peeled),
      deepenNot: oids,
      protocol: head.protocol,
      ...(readable === undefined ? {} : { readable }),
      // What the build weighs in a reader's admission (engine-reader.ts): a clone (no haves) sends
      // about every object, so it weighs the repository's count; a fetch with haves walks and sends
      // only what's past them, so it weighs the base alone (eng-load, 2026-12-16: the walk and the
      // count scale with the fetch; the repository shows only as mmapped, reclaimable pages). The
      // engine's own gate is the bound when this is wrong.
      ...(head.haves.length === 0 ? { objects: objectsOf(packs) } : {}),
    };
    const network = ForksSql.selectNetwork(sql);
    return {
      engine,
      // A flight's follow outlives the call's 10-minute grant (cover-flight.md, "A follow past ten
      // minutes"): its own, accepted only by /flight/follow and only for this repository's flights,
      // which the engine looks up by the grant's repo. Only for a reader nothing is judged for
      // (readable) and no fork's packs are lent to: any flight here holds only what it may read.
      ...(readable === undefined && keys.length === 0
        ? { follow: await grant("follow") }
        : {}),
      affinity:
        network === undefined
          ? storageKey(context.entity.repoId)
          : "n" + String(network),
    };
  };

  // A full clone never needs delta search: the stored packs back to back. A clone wants every ref,
  // so include-tag adds nothing the stream lacks.
  // Each clone's path is logged, one line, with why it wasn't streamed from the stored packs: a slow
  // first byte on githost.ai then says whether it waited on a build or on something after the plan.
  const clonePath = (path: string): void => {
    console.info(
      `packs: clone of r${String(context.entity.repoId)} ${path} (${String(packs.length)} packs listed)`,
    );
  };
  if (head.haves.length === 0 && !(complete && head.done))
    clonePath(
      `built by the engine: ${complete ? "not done" : incomplete(head, readable !== undefined, keys.length > 0)}`,
    );
  if (complete && head.done && head.haves.length === 0) {
    const declined = cloneDeclined(packs);
    if (declined === undefined) {
      const streamed = packs.filter((p) => !p.hidden);
      const keys = streamed.map((p) => p.key);
      clonePath(`streamed from ${String(keys.length)} stored packs`);
      return {
        stream: { acks: [], ready: true, shallowInfo: NO_SHALLOW },
        concat: {
          ...(await grant()),
          packs: keys,
          objects: objectsOf(streamed),
        },
        bytes: CoverOps.concatBytes(streamed.map((p) => p.bytes)),
      };
    }
    // Else the cover, one stored pack of what the advertised refs reach, and the packs listed since
    // (cover-ops.ts), or when those don't stream, a tail the engine builds beyond it: what the
    // pushes since brought, never the whole clone's pack.
    const now = Date.now();
    const c = context.storage.transactionSync(() =>
      CoverOps.covered(sql, packs, head.wants, now),
    );
    // A tail is built from exactly the packs the engine's build of this clone would read
    // (packsFor, as `grant`), by the same walk: it can send nothing that build wouldn't (rev-auth).
    const served = c;
    if (served !== undefined) {
      clonePath(
        `streamed from the cover${served.tail === undefined ? "" : " and a tail beyond it"}, not the stored packs: ${declined}`,
      );
      // The next cover, asked while this one serves: queued, started by the repository's alarm.
      if (CoverOps.renewDue(sql, served, now))
        CoverOps.ask(context, now, head.wants);
      const stream = {
        stream: { acks: [], ready: true, shallowInfo: NO_SHALLOW },
        ...(await CoverOps.concatOf(context, forId, packs, served)),
      };
      if (served.tail === undefined) return stream;
      return {
        ...stream,
        tail: {
          request: {
            ...(await grant()),
            wants: [...head.wants],
            haves: [...served.tail.haves],
            exclude: [...served.tail.exclude],
          },
          fallback: await engineCall([]),
        },
      };
    }
    // None: one is asked for, so the clones after this one stream it. A caller that takes lines
    // waits for a rest beside a base, a fetch's work, told how it goes; for a base, or with any
    // other caller, the engine builds this one, as before.
    const asked = CoverOps.ask(context, now, head.wants);
    // Larger than any engine's disk: the engine path would fill until the disk is full and fail
    // minutes in (it refuses at its first range now). Such a clone waits for the cover, which reads
    // the stored packs by range, or is told to come back for it.
    const waits = asked?.waits === true && canWait;
    const filled = packs.reduce((n, p) => (p.hidden ? n : n + p.bytes), 0);
    if (!waits && filled > LARGEST_ENGINE_DISK) {
      clonePath(
        `refused, no cover ready and ${String(filled)} bytes is past any engine's disk: ${declined}`,
      );
      // A cover read from the stored packs (re-headed) needs no engine disk and comes; a counted
      // one fills them all and can't, so the client is told why rather than to come back.
      const counted = reheadDeclined(packs);
      return {
        error:
          counted === undefined
            ? `githost: this repository's packs (${String(filled)} bytes) are larger than an engine's disk, so it can be cloned only from a ready cover; one is being made, try again shortly`
            : `githost: this repository's packs (${String(filled)} bytes) are larger than an engine's disk, and its cover can't be made from them as they are (${counted}); it can't be cloned until that clears`,
      };
    }
    clonePath(
      `${waits ? "waits for a cover" : "built by the engine"}, no cover ready: ${declined}`,
    );
    if (waits)
      return {
        wait: {
          jobId: asked.jobId,
          stream: { acks: [], ready: true, shallowInfo: NO_SHALLOW },
          // A whole cover built as a flight: followed as it's written (cover-flight.md). Only here,
          // where every want is a ref's and nothing is shallow or filtered: a reader that would be
          // judged (readable) never reaches this branch, so a shared pack holds nothing hidden from it.
          ...(asked.flight === undefined
            ? {}
            : {
                follow: {
                  prefix: asked.flight.prefix,
                  plan: await CoverOps.flightPlan(asked.flight),
                  head: {
                    // The follow's own grant, for the whole follow (FOLLOW_CAP_MS): accepted only by
                    // /flight/follow, so its reopens late in a long build are let in.
                    ...(await grant("follow")),
                    tags: GitSql.selectTags(sql).map(
                      (t) => t.oid + ":" + t.peeled,
                    ),
                    deepenNot: [],
                    protocol: head.protocol,
                    follow: true,
                    objects: objectsOf(packs),
                  },
                },
              }),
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
  // No refusal at plan time: the packs' summed bytes count an object once per pack that holds it
  // (covers beside what they cover), 4.3 GiB for a 491 MiB clone of githost/githost. A flight has
  // no size ceiling of its own (flight-bounds.ts PIECE_BYTES); the engine's disk bounds it.
  return await engineCall(deepenNot.oids);
}

/**
 * A grant over the live packs, and `borrowed`, a fork pull head's lent keys: the prefixes to read, its live packs (the engine serves from all of
 * them; a concat names its subset beside), and the forget list every grant carries. A fetch or a
 * code read writes nothing; a push (a merge's pack) writes the repository's own prefix, as does a
 * Container job (a repack's output), whose grant lives for the job (JOB_GRANT_MS).
 */
async function grantFor(
  context: Repo.Context,
  purpose: "fetch" | "code" | "push" | "job" | "follow",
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
    ttlMs:
      purpose === "job"
        ? JOB_GRANT_MS
        : purpose === "follow"
          ? FOLLOW_CAP_MS
          : REQUEST_GRANT_MS,
  });
  return { grant, scope };
}

/**
 * The prefixes a grant reads (the engine's egress takes one path segment each): every prefix the
 * live keys sit under (a fork's borrowed packs live under their ancestor's), then the repository's
 * own, in that order and once each, so the digest is stable (the gateway's readsNamed).
 */
/** Why a clone isn't complete, each reason that applies, so its log line says which. */
function incomplete(head: FetchHead, byId: boolean, forked: boolean): string {
  const why = [
    head.shallow.length > 0 ? "shallow" : "",
    head.deepen !== null ||
    head.deepenSince !== null ||
    head.deepenNot.length > 0
      ? "a deepen"
      : "",
    head.filter !== null ? `a filter (${head.filter})` : "",
    byId ? "a want to check" : "",
    forked ? "a fork's" : "",
  ].filter((w) => w !== "");
  return why.join(", ");
}

function readPrefixes(keys: readonly string[], repo: string): string[] {
  const prefixes = keys.map((k) => k.slice(0, Math.max(0, k.indexOf("/"))));
  return [...new Set([...prefixes.filter((p) => p !== ""), repo])];
}

/** A repository's storage key: its R2 prefix and its EngineDomain's name. */
function storageKey(repoId: number): string {
  return "r" + String(repoId);
}

export { grantFor, planFetch, readPrefixes, storageKey };
