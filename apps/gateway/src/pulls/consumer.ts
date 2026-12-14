// The `collab` queue's consumer (events router, src/events/queue.ts collabWants). One envelope per
// invocation (max_batch_size 1), each a fixed number of subrequests:
// - a pull request opened, reopened or given a new head: its mergeability, size, code owners and
//   paths, so the review index has them and its owners are asked for a review without anyone
//   opening the pull request (state 1, engine 1, Repo DO 1);
// - `collab.mergeable` (pulls/mergeable.ts), after its base moved: a page of checks to queue
//   (Repo DO 1), or one pull request's check (Repo DO 1, engine 1, Repo DO 1);
// - a push that moves the default branch: its new commits' messages close ("Fixes #n") and
//   reference issues (state 1, merged pull request? 1, engine log 1, Repo DO 1). When the push
//   is a pull request's merge, its head's commits count too (squash and rebase merges) and
//   what they close names the pull request and the merge commit;
// - `collab.auto_merge` (pulls/automerge.ts): merge a pull request as whoever enabled its
//   auto-merge, once nothing blocks them (≤10, see autoMerge);
// - `collab.cross_reference_out` from a public repository: the issues it named in other
//   repositories get a cross-referenced event (1 each, at most MAX_FOREIGN_REFS);
// - a push naming the fork branch's pull requests (`outgoing_pulls`): each is re-synced
//   (pulls/forks.ts syncForkPulls: at most 12, FORK_PULLS_FOLLOWED of them; the rest go on as
//   one `collab.fork_sync` envelope, 1 more). A push that is both (a fork's default branch)
//   reads its commits here (4) and sends the re-sync as its own `collab.fork_sync` envelope (1).
// - `repository deleted` naming fork links: each other side is told (1 each, at most 10).
// - `collab.queue` (pulls/queue.ts), one merge queue entry per envelope: build its group (Repo DO
//   1, engine 1, Repo DO 1 = 3), land it (Repo DO 1 ‖ authorizeAs 3, then Repo DO 1 = 5), enter
//   it from auto-merge (Repo DO 1), or tick (Repo DO 1). See queueStep.
import { gitIdentity, noreplyHost } from "../accounts/git-identity";
import { parseRepo } from "../accounts/names";
import { engineFetch } from "../budget";
import { ZERO_ID } from "../wire";
import type { Env } from "../env";
import { repoStub } from "../env";
import { authorizeAs } from "../auth/authorize";
import { changedPaths, type EngineMerge, mergePullNow } from "./merge";
import { actorId, type QueueBody, type RepoEvent } from "../events/emit";
import { keyedQueue, keyOf } from "../events/shards";
import { MAX_FOREIGN_REFS } from "../issues/store";
import type { Kind } from "../registry";
import { type ForkPush, forkDeleted, forkPushOf, syncForkPulls } from "./forks";
import type { Owners } from "./owners";
import { REF_PATHS } from "../overlap/store";
import { type BuildResult, headCommit, type QueueStep } from "./queue";
import type { MergeableStep } from "./mergeable";
import { deletePacks } from "../packstore";
import {
  CLOSE_FILES,
  type CloseFiles,
  closeFiles,
} from "../conversations/close";
import type { PushHooksWrite } from "../pushhooks/types";
import { judgeWrite } from "../pushhooks/write";

/**
 * Commits read per page of a default-branch push (the newest first). A push of more goes on as
 * COMMIT_REFS envelopes, a page each, `refs_after` the last commit read, until the walk is done:
 * every commit's "Fixes #n" closes n. Each page: the Repo DO 2, the engine 1, the Repo DO's
 * collab 1 and a send 1.
 */
export const MAX_PUSH_COMMITS = 100;
/**
 * A page's messages, at most this many characters: each message is read whole up to a body's
 * 65,536, and a page stops early past this, so one collab call takes at most 256 Ki characters
 * (≤ 37,449 closing keywords, local rows).
 */
export const COMMIT_PAGE_CHARS = 262_144;
/** One message, at most this many characters: an issue body's cap. */
export const MAX_MESSAGE_CHARS = 65_536;
/** The next page of a push's commit references (commitRefs), sent on by the page before. */
export const COMMIT_REFS = "collab.commit_refs";

/** The push payload's fields read here (repo.ts emitRefUpdate sets each). */
type PushPayload = {
  ref: string;
  before: string;
  after: string;
  created: boolean;
  deleted: boolean;
  /** The repository's default branch after the update, null for one without. */
  default_branch: string | null;
  /** A COMMIT_REFS page: the last commit the page before read (the engine's `after`). */
  refs_after?: string | undefined;
};
type Source = {
  type: string;
  number: number;
  title: string;
  pull: boolean;
  repo: string;
};

/** A push's fork pull requests to re-sync, sent on by the push's own invocation (handle). */
export const FORK_SYNC = "collab.fork_sync";

const actorOf = (e: RepoEvent, repo: string) => ({
  repo,
  name: e.actor.login,
  kind: e.actor.kind as Kind,
  ...(actorId(e.actor) !== null ? { id: actorId(e.actor)! } : {}),
});

export async function collabConsumer(
  batch: MessageBatch<QueueBody>,
  env: Env,
): Promise<void> {
  // One envelope an invocation (max_batch_size 1), in code as well as config: the rest come back.
  for (const msg of batch.messages.slice(1)) msg.retry();
  for (const msg of batch.messages.slice(0, 1)) {
    try {
      await handle(env, msg.body, lastDelivery(msg));
      msg.ack();
    } catch (e) {
      console.error(`collab queue: ${(e as Error).message}`);
      msg.retry();
    }
  }
}

/**
 * The delivery after which the queue gives up on a message: githost-collab's max_retries is 10
 * (wrangler.jsonc, wrangler.production.jsonc), so the 11th. A check that fails then is noted as
 * failed, so the pull request never says "checking" for good.
 */
export const LAST_ATTEMPT = 11;

/** Is this the message's last delivery (LAST_ATTEMPT)? */
export const lastDelivery = (m: { attempts: number }): boolean =>
  m.attempts >= LAST_ATTEMPT;

/** What a check needs of the Repo DO: a real stub, or a test's fake. */
type CheckStub = Pick<ReturnType<typeof repoStub>, "noteCheck">;

/**
 * Re-sync a fork push's pull requests, FORK_PULLS_FOLLOWED here and the rest on as one more
 * `collab.fork_sync` envelope naming only them (1 send). Without a queue (no binding) the rest
 * wait for the branch's next push, and the log says so.
 */
async function forkSync(env: Env, e: RepoEvent, fork: ForkPush): Promise<void> {
  const rest = await syncForkPulls(env, fork);
  if (rest.length === 0) return;
  // The repository's own shard, as every send here picks it.
  const queue = keyedQueue(env, "COLLAB_QUEUE", keyOf(e));
  if (queue === undefined) {
    console.error(
      `fork sync ${fork.fork} ${fork.ref}: ${rest.length} pull requests left for the next push (no queue)`,
    );
    return;
  }
  await queue.send({
    ...e,
    type: FORK_SYNC,
    payload: { ...(e.payload as object), outgoing_pulls: rest },
  });
}

async function handle(env: Env, b: QueueBody, last: boolean): Promise<void> {
  if (b.type === "githost.state") return;
  const e = b as RepoEvent;
  if (e.type === "push") {
    const p = e.payload as PushPayload;
    const moved =
      !p.created &&
      !p.deleted &&
      p.default_branch !== null &&
      p.ref === `refs/heads/${p.default_branch}`;
    if (moved) await commitRefs(env, e, p);
    const fork = forkPushOf(e);
    // Both in one invocation would be 4 + 12 of BUDGET's 16: the re-sync goes on as its own envelope.
    // The event's own shard (events/shards.ts), as the router chose it.
    const queue = keyedQueue(env, "COLLAB_QUEUE", keyOf(e));
    if (fork !== undefined && moved && queue !== undefined)
      await queue.send({ ...e, type: FORK_SYNC });
    else if (fork !== undefined) await forkSync(env, e, fork);
  } else if (e.type === COMMIT_REFS) {
    await commitRefs(env, e, e.payload as PushPayload);
  } else if (e.type === CLOSE_FILES) {
    const rn = parseRepo(e.repo.full_name);
    const job = closeJob(e.payload);
    if (rn !== undefined && job !== null) {
      const rest = await closeFiles(env, rn.full, actorOf(e, rn.handle), job);
      if (rest.length > 0) await sendClose(env, e, { ...job, numbers: rest });
    }
  } else if (e.type === FORK_SYNC) {
    const fork = forkPushOf({ ...e, type: "push" });
    if (fork !== undefined) await forkSync(env, e, fork);
  } else if (e.type === "pull_request") {
    await headCheck(env, e, last);
  } else if (e.type === "collab.mergeable") {
    await mergeableStep(env, e, last);
  } else if (e.type === "collab.auto_merge") {
    await autoMerge(env, e);
  } else if (e.type === "collab.queue") {
    await queueStep(env, e);
  } else if (
    e.type === "collab.cross_reference_out" &&
    e.repo.visibility === "public"
  ) {
    await foreignRefs(env, e);
  } else if (e.type === "repository" && e.action === "deleted") {
    await forkDeleted(env, e);
  }
}

/** The default branch moved from `before` to `after`: read the new commits' messages. */
async function commitRefs(
  env: Env,
  e: RepoEvent,
  p: PushPayload,
): Promise<void> {
  const rn = parseRepo(e.repo.full_name);
  if (rn === undefined) return;
  const stub = repoStub(env, rn.full);
  const s = await stub.stateFor([]); // key and packs only
  if (s.key === null) return;
  const pr = await stub.mergedPullAt(p.after);
  const res = await engineFetch(env, `${env.ENGINE_URL}/repos/${s.key}/log`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      packs: s.packs,
      start: pr !== null ? [p.after, pr.head] : [p.after],
      hide: [p.before],
      limit: MAX_PUSH_COMMITS,
      ...(p.refs_after !== undefined ? { after: p.refs_after } : {}),
    }),
  });
  if (res.status === 422) {
    // Past the engine's walk caps (LOG_COMMITS, LOG_TIME): a retry can't change it.
    console.error(
      `commit references in ${rn.full}: stopped at ${p.refs_after ?? "the tip"}: ${(await res.text()).slice(0, 200)}`,
    );
    return;
  }
  if (!res.ok) throw new Error(`engine log: ${res.status}`);
  const log = await res.json<{ oid: string; message: string }[]>();
  const { page, more } = commitPage(log);
  const last = page.at(-1);
  // The next page on the event's own shard (events/shards.ts).
  const queue = keyedQueue(env, "COLLAB_QUEUE", keyOf(e));
  if (more && last !== undefined && queue !== undefined)
    await queue.send({
      ...e,
      type: COMMIT_REFS,
      payload: { ...p, refs_after: last.oid },
    });
  // Oldest first, so a later "Fixes" sees the issue as its earlier commits left it (within a
  // page; a later page holds older commits).
  const commits = page
    .filter((c) => c.message.includes("#"))
    .reverse()
    .map((c) => ({
      oid: c.oid,
      message: c.message.slice(0, MAX_MESSAGE_CHARS),
    }));
  // A merged pull request's body may close issue files even when no commit names one.
  if (commits.length === 0 && pr === null) return;
  const r = await stub.collab(actorOf(e, rn.handle), {
    op: "commitRefs",
    commits,
    ...(pr !== null ? { via: { pull: pr.number, commit: p.after } } : {}),
  });
  if ("error" in r) {
    console.error(`commit references in ${rn.full}: ${r.error}`);
    return;
  }
  // Closing numbers no database issue holds: issue files' to close, as their own envelope.
  // (`ok` is unknown, which the RPC stub's type doesn't carry: read it as the JSON it is.)
  const ok: unknown = Reflect.get(r, "ok");
  const files =
    typeof ok === "object" &&
    ok !== null &&
    "files" in ok &&
    Array.isArray(ok.files)
      ? ok.files.filter((n): n is number => typeof n === "number")
      : [];
  if (files.length > 0)
    await sendClose(env, e, {
      numbers: files,
      pull: pr?.number ?? null,
      commit: p.after,
    });
}

/** Issue files to close (conversations/close.ts), as a CLOSE_FILES envelope: one queue send. */
async function sendClose(env: Env, e: RepoEvent, job: CloseFiles) {
  const queue = keyedQueue(env, "COLLAB_QUEUE", keyOf(e));
  if (queue === undefined) return;
  await queue.send({ ...e, type: CLOSE_FILES, payload: job });
}

/**
 * The commits one page takes from the engine's log (newest first): all of them, or fewer when
 * their messages pass COMMIT_PAGE_CHARS (always at least one). `more`: a page follows.
 */
export function commitPage<T extends { oid: string; message: string }>(
  log: T[],
): { page: T[]; more: boolean } {
  let chars = 0;
  const page: T[] = [];
  for (const c of log) {
    const n = Math.min(c.message.length, MAX_MESSAGE_CHARS);
    if (page.length > 0 && chars + n > COMMIT_PAGE_CHARS)
      return { page, more: true };
    chars += n;
    page.push(c);
  }
  return { page, more: log.length >= MAX_PUSH_COMMITS };
}

/** The engine's mergeability answer, asked for every method, code owners and size (engine api.rs). */
type Checked = {
  merge: MethodState;
  squash: MethodState;
  rebase: MethodState;
  owners: Owners;
  size: { files: number; additions: number; deletions: number };
  paths?: { paths: string[]; truncated: boolean } | undefined;
};
type MethodState = {
  /** "unavailable": rebase only, past the engine's REBASE_LIMIT (merge and squash still answer). */
  state: "up-to-date" | "fast-forward" | "clean" | "conflict" | "unavailable";
  reason?: string | undefined;
  conflicts: string[];
  conflictCommit?: string | null | undefined;
};

/**
 * Pull request `n` at `head` against its base's `tip`: mergeability per method, size and code
 * owners in one engine call, noted for the review index (Repo DO noteCheck). With `paths`, also
 * its paths for overlap. Engine 1 + Repo DO 1.
 */
export async function check(
  env: Pick<Env, "ENGINE_URL" | "INTERNAL_SECRET">,
  stub: CheckStub,
  job: { key: string; packs: string[]; head: string; tip: string },
  n: number,
  paths: boolean,
  last: boolean,
): Promise<void> {
  // `final`: the engine's clear answer past its caps (a 422), which a retry can't change.
  const failed = async (why: string, final = false) => {
    if (!last && !final) throw new Error(why);
    // The queue's last delivery: say so on the pull request (its page checks again when opened).
    console.error(`mergeability ${n}: ${why}; noted as failed`);
    await stub.noteCheck(n, {
      head: job.head,
      tip: job.tip,
      mergeable: "error",
      conflicts: null,
      size: null,
      methods: null,
      failedAt: Date.now(),
    });
  };
  let res: Response;
  try {
    res = await engineFetch(
      env,
      `${env.ENGINE_URL}/repos/${job.key}/mergeability`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        // Every method (the gate and the pull request's own page read them from the note), its
        // size, merge-base(base, head)..head as its diff counts it, and its code owners. `paths`:
        // the pull request's own paths for overlap, measured against the base it states, in the
        // same tree diff as its code owners (overlap/store.ts measure).
        body: JSON.stringify({
          packs: job.packs,
          ours: job.tip,
          theirs: job.head,
          owners: true,
          size: true,
          ...(paths ? { paths: REF_PATHS } : {}),
        }),
      },
    );
  } catch (err) {
    await failed(`engine mergeability: ${(err as Error).message}`);
    return;
  }
  if (!res.ok) {
    await failed(`engine mergeability: ${res.status}`, res.status === 422);
    return;
  }
  const out = await res.json<Checked>();
  const methods = { merge: out.merge, squash: out.squash, rebase: out.rebase };
  const conflict = out.merge.state === "conflict";
  await stub.noteCheck(
    n,
    {
      head: job.head,
      tip: job.tip,
      mergeable: conflict
        ? "conflict"
        : out.merge.state === "clean"
          ? "clean"
          : "fast-forward",
      conflicts: conflict ? out.merge.conflicts : null,
      size: out.size,
      methods,
      owners: out.owners,
    },
    out.paths?.paths,
  );
}

/**
 * A pull request's head is new: its mergeability, size, code owners and paths, noted so the review
 * index has them without anyone opening it. 3 subrequests: DO state, engine, DO note.
 */
async function headCheck(env: Env, e: RepoEvent, last: boolean): Promise<void> {
  // issues/store.ts record: pull_request is null only when the pull request's row is gone.
  const p = e.payload as {
    number: number;
    pull_request: { head: { sha: string }; base: { ref: string } } | null;
  };
  const rn = parseRepo(e.repo.full_name);
  if (rn === undefined || p.pull_request === null) return;
  const head = p.pull_request.head.sha;
  const base = p.pull_request.base.ref;
  const stub = repoStub(env, rn.full);
  const s = await stub.stateFor([`refs/heads/${base}`]);
  const tip = s.refs.find((r) => r.name === `refs/heads/${base}`)?.oid;
  if (s.key === null || tip === undefined) return;
  await check(
    env,
    stub,
    { key: s.key, packs: s.packs, head, tip },
    p.number,
    true,
    last,
  );
}

/**
 * `collab.mergeable` (pulls/mergeable.ts), after a base moved or a pull request was retargeted.
 * - page: queue the next page's checks, Repo DO 1.
 * - pull: the job 1, then check's engine 1 and note 1 = 3 (1 when already checked or stale).
 * - auto, head: the next page of pull requests reconsidered for auto-merge, or refreshed after
 *   their head's checks changed, and a step for the rest: Repo DO 1.
 */
async function mergeableStep(
  env: Env,
  e: RepoEvent,
  last: boolean,
): Promise<void> {
  const step = e.payload as MergeableStep;
  const rn = parseRepo(e.repo.full_name);
  if (rn === undefined) return;
  const stub = repoStub(env, rn.full);
  if (step.op === "auto" || step.op === "head") {
    await stub.mergeableContinue(step, e.actor);
    return;
  }
  if (step.op === "page") {
    await stub.mergeablePage(
      {
        name: e.actor.login,
        kind: e.actor.kind as Kind,
        ...(actorId(e.actor) !== null ? { id: actorId(e.actor)! } : {}),
      },
      step,
    );
    return;
  }
  const job = await stub.mergeableJob(step.number);
  if (job === undefined) return;
  // Its paths are its head's, measured when the head moved: a base move doesn't change them.
  await check(env, stub, job, step.number, false, last);
}

/**
 * One merge queue step (pulls/queue.ts). Every DO half checks the entry's generation, so a
 * step that's stale (the queue moved on) or delivered twice does nothing.
 * - build: queueBuildJob 1, engine merge 1, queueBuilt 1 = 3; push hooks +1 Loader, +1 the code
 *   on a cold isolate, +1 the pack's delete when they refuse = 6. On an engine failure, queueBuilt
 *   counts the attempt and the message is retried (each delivery is its own invocation).
 * - land: queueLandJob 1 ‖ the enqueuer's grants 3, the changed paths when a path check needs
 *   them (engine 1), then queueLand 1 = 6.
 * - enqueue: queueStepEnqueue 1. tick: queueTick 1.
 */
async function queueStep(env: Env, e: RepoEvent): Promise<void> {
  const p = e.payload as QueueStep;
  const rn = parseRepo(e.repo.full_name);
  if (rn === undefined) return;
  const stub = repoStub(env, rn.full);
  const actor = actorOf(e, rn.handle);
  if (p.op === "tick") {
    await stub.queueTick(p.base);
    return;
  }
  if (p.op === "enqueue") {
    const r = await stub.queueStepEnqueue(actor, p.number, p.head);
    if ("error" in r)
      console.log(
        `merge queue ${rn.full}#${p.number}: not enqueued (${r.error})`,
      );
    return;
  }
  if (p.op === "land") {
    const [job, auth] = await Promise.all([
      stub.queueLandJob(p.number, p.gen),
      authorizeAs(env, { login: e.actor.login, id: actorId(e.actor) }, rn),
    ]);
    if (job === undefined) return;
    // The enqueuer's path grants (and the hooks rule) cover the pull request's changes, as at
    // enqueue: a grant narrowed since doesn't land past it. One engine call, only when needed.
    let may: boolean | string = auth.can("pulls:merge", job.base).ok;
    const gate = auth.paths();
    const src = job.source;
    if (may === true && gate.needed(src?.toDefault ?? true)) {
      const ch =
        src === null
          ? ({ ok: true, paths: [], complete: false } as const)
          : await changedPaths(env, src.key, src.packs, src.tip, src.head);
      if (!ch.ok) throw new Error(`merge queue land: engine ${ch.message}`);
      const ok = gate.check(ch.paths, ch.complete, src?.toDefault ?? true);
      if (!ok.ok) may = ok.reason;
    }
    const r = await stub.queueLand(p.number, p.gen, may, auth.teams());
    if ("error" in r)
      throw new Error(`merge queue land ${rn.full}#${p.number}: ${r.error}`);
    return;
  }
  const job = await stub.queueBuildJob(p.number, p.gen);
  if (job === undefined) return;
  let result: BuildResult;
  let pack: { key: string; objects: number; bytes: number } | null = null;
  let hookWrite: PushHooksWrite | undefined;
  try {
    const res = await engineFetch(
      env,
      `${env.ENGINE_URL}/repos/${job.key}/merge`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          packs: job.packs,
          key: `${job.key}/${Date.now()}-${crypto.randomUUID()}.pack`,
          ours: job.ours,
          theirs: job.theirs,
          method: job.method,
          // Never a fast-forward, whatever the method: a group is always a commit of its own (a
          // rebase replays the commits with the enqueuer as committer, now), so only checks run on
          // the group count, never ones the pull request's head already had (GitHub's way).
          fastForward: false,
          message: job.message,
          ...gitIdentity(
            { login: job.enqueuer.name, id: job.enqueuer.id },
            noreplyHost(env),
          ),
          author: gitIdentity(
            { login: job.author, id: job.authorId },
            noreplyHost(env),
          ),
          // The host's clock (the ref log's and events'), not the engine machine's.
          now: Math.floor(Date.now() / 1000),
          // Push hooks: the change lists for the base's move to this group.
          ...(job.hooks !== null
            ? {
                hooks: {
                  ref: job.hooks.ref,
                  ...(job.hooks.spec !== undefined
                    ? { spec: job.hooks.spec }
                    : {}),
                  ...(job.hooks.head !== undefined
                    ? { head: job.hooks.head }
                    : {}),
                },
              }
            : {}),
        }),
      },
    );
    if (!res.ok) {
      const v = await res.json<{
        error?: string | undefined;
        reason?: string | undefined;
      }>();
      result = {
        ok: false,
        error: v.reason ?? v.error ?? `engine: ${res.status}`,
      };
    } else {
      const v = await res.json<EngineMerge>();
      if (v.method === "conflict")
        result = { ok: false, conflicts: v.conflicts };
      else {
        result = {
          ok: true,
          oid: v.oid,
          commit: headCommit(v.commit, v.oid),
          made: [
            ...new Set([
              v.oid,
              ...("rewritten" in v ? v.rewritten.map(([, to]) => to) : []),
            ]),
          ],
        };
        if ("pack" in v) pack = v.pack;
        // Push hooks judge the base's move to the group, as they would a merge (pulls/merge.ts):
        // as no admin, since no one's authorization is read here.
        if (job.hooks !== null) {
          const [headRef, headTip] = job.hooks.head ?? [];
          const verdict = await judgeWrite(
            {
              env,
              repoKey: job.key,
              reg: job.hooks.reg,
              packs: job.packs,
              update: { ref: job.base, old: job.ours, new: v.oid },
              head:
                headRef === undefined
                  ? null
                  : { ref: headRef, oid: headTip ?? ZERO_ID },
              pusher: { name: job.enqueuer.name, kind: job.enqueuer.kind },
              admin: false,
              hooksGranted: false,
              adminOnly:
                "The merge queue merges as no admin and checks no path grants, so a change to .githost/ through it is refused: an admin can merge this pull request directly.",
              registering: () => stub.pushHookRegistering(),
              bundleCode: async (bundle) => {
                const code = await stub.pushHookBundle(bundle);
                if (code === undefined)
                  throw new Error("the registration changed meanwhile");
                return code;
              },
            },
            v.hooks ?? { error: "the engine's merge didn't answer them" },
          );
          hookWrite = verdict.write;
          if (verdict.refused !== null) {
            result = { ok: false, refused: verdict.refused };
            if (pack !== null)
              await deletePacks(env, [pack.key]).catch(() => {});
            pack = null;
          }
        }
      }
    }
  } catch (err) {
    result = { ok: false, error: (err as Error).message };
  }
  const r = await stub.queueBuilt(p.number, p.gen, result, pack, hookWrite);
  if ("error" in r)
    throw new Error(`merge queue build ${rn.full}#${p.number}: ${r.error}`);
  // The engine failed and the entry has attempts left: the queue delivers the step again.
  if (r.ok === "retry")
    throw new Error(
      `merge queue build ${rn.full}#${p.number}: ${"error" in result ? result.error : "retry"}`,
    );
}

/** A public repository's issue named issues elsewhere: record it on each. */
async function foreignRefs(env: Env, e: RepoEvent): Promise<void> {
  // issues/store.ts crossReferences: refs naming other repositories, so each has `repo`.
  const p = e.payload as {
    source: Source;
    refs: { repo: string | null; number: number }[];
  };
  for (const ref of p.refs.slice(0, MAX_FOREIGN_REFS)) {
    const rn = ref.repo !== null ? parseRepo(ref.repo) : undefined;
    if (rn === undefined) continue;
    const r = await repoStub(env, rn.full).collab(actorOf(e, rn.handle), {
      op: "crossReferencedFrom",
      n: ref.number,
      source: p.source,
    });
    if ("error" in r)
      console.error(`cross-reference to ${rn.full}#${ref.number}: ${r.error}`);
  }
}

/**
 * `collab.auto_merge` (pulls/automerge.ts): merge pull request `number` as its enabler, if it's
 * still at `head`, its auto-merge still on, and the enabler may still merge into its base.
 * Subrequests: the job 1 and the enabler's grants 3 (in parallel), then mergePullNow's ≤6; after
 * an engine failure (so no addPack or merge) ≤1 to say it didn't merge. At most 10, fixed.
 */
async function autoMerge(env: Env, e: RepoEvent): Promise<void> {
  // automerge.ts autoMergeDue sets each.
  const p = e.payload as {
    number: number;
    head: string;
    tip: string;
    id: number | null;
  };
  const rn = parseRepo(e.repo.full_name);
  if (rn === undefined) return;
  const stub = repoStub(env, rn.full);
  const login = e.actor.login;
  const [job, auth] = await Promise.all([
    stub.autoMergeJob(p.number),
    authorizeAs(env, { login, id: p.id }, rn),
  ]);
  // Gone, merged, closed, disabled, re-enabled by someone else, or a newer head: nothing to do.
  if (
    job === null ||
    job.auto.by.toLowerCase() !== login.toLowerCase() ||
    job.auto.id !== p.id ||
    job.pull.head !== p.head
  )
    return;
  const actor = {
    repo: rn.handle,
    name: job.auto.by,
    kind: job.auto.byKind,
    ...(job.auto.id !== null ? { id: job.auto.id } : {}),
    // For whom: the owner kept when it was enabled (rows from before: none).
    ...job.auto.for,
  };
  if (!auth.can("pulls:merge", job.pull.target).ok) {
    await stub.collab(actor, {
      op: "disableAutoMerge",
      n: p.number,
      reason:
        "the user who enabled auto-merge can no longer merge into the base branch",
    });
    return;
  }
  const out = await mergePullNow(
    env,
    stub,
    job.key,
    actor,
    {
      name: job.auto.by,
      admin: auth.can("members:admin").ok,
      auto: true,
      teams: auth.teams(),
    },
    {
      pull: job.pull,
      method: job.auto.method,
      title: job.auto.title,
      message: job.auto.message,
    },
    // The enabler's grants now: a path grant narrowed since doesn't merge past it.
    auth.paths(),
  );
  if (!out.ok) {
    console.log(
      `auto-merge ${rn.full}#${p.number}: not merged (${out.status} ${out.message})`,
    );
    // The enabler's grants don't cover what it changes: that won't pass on its own, so say why.
    if (out.status === 403) {
      await stub.collab(actor, {
        op: "disableAutoMerge",
        n: p.number,
        reason: out.message,
      });
      return;
    }
    // Blocked: the Repo DO already cleared the due mark (prepareMerge, merge). A conflict or an
    // unsupported method won't change until the head or base does, which queues it again. Only an
    // engine failure (before addPack and merge) needs saying, so a later trigger may retry.
    if (out.status >= 500)
      await stub.autoMergeMissed(p.number, `${p.head}:${p.tip}`);
    // A push hook's refusal (422, pulls/merge.ts): said on the pull request, never retried until
    // something changes.
    else if (out.hooks === true)
      await stub.autoMergeRefused(
        actor,
        p.number,
        p.head,
        `${p.head}:${p.tip}`,
        out.message,
      );
  }
}

/** A CLOSE_FILES envelope's payload, read back from the queue's JSON; null when it isn't one. */
function closeJob(v: unknown): CloseFiles | null {
  if (typeof v !== "object" || v === null) return null;
  const numbers =
    "numbers" in v && Array.isArray(v.numbers)
      ? v.numbers.filter((n): n is number => typeof n === "number")
      : [];
  const commit =
    "commit" in v && typeof v.commit === "string" ? v.commit : null;
  const pull = "pull" in v && typeof v.pull === "number" ? v.pull : null;
  return numbers.length === 0 || commit === null
    ? null
    : { numbers, pull, commit };
}
