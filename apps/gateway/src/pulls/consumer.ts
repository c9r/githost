// The `collab` queue's consumer (events router, src/events/queue.ts collabWants). One envelope per
// invocation (max_batch_size 1), each a fixed number of subrequests:
// - a pull request opened, reopened or given a new head: its code owners, so they're asked for a
//   review without anyone opening the pull request (state 1, engine 1, Repo DO 1);
// - a push that moves the default branch: its new commits' messages close ("Fixes #n") and
//   reference issues (state 1, merged pull request? 1, engine log 1, Repo DO 1). When the push
//   is a pull request's merge, its head's commits count too (squash and rebase merges) and
//   what they close names the pull request and the merge commit;
// - `collab.auto_merge` (pulls/automerge.ts): merge a pull request as whoever enabled its
//   auto-merge, once nothing blocks them (≤10, see autoMerge);
// - `collab.cross_reference_out` from a public repository: the issues it named in other
//   repositories get a cross-referenced event (1 each, at most MAX_FOREIGN_REFS);
// - a push naming the fork branch's pull requests (`outgoing_pulls`): each is re-synced
//   (pulls/forks.ts: the fork's state 1, then 3 each, at most FORK_PULLS_FOLLOWED).
// A push can be both (a fork's default branch): 4 + 1 + 3 × 3 = 14.
// - `repository deleted` naming fork links: each other side is told (1 each, at most 10).
// - `collab.queue` (pulls/queue.ts), one merge queue entry per envelope: build its group (Repo DO
//   1, engine 1, Repo DO 1 = 3), land it (Repo DO 1 ‖ authorizeAs 3, then Repo DO 1 = 5), enter
//   it from auto-merge (Repo DO 1), or tick (Repo DO 1). See queueStep.
import { parseRepo } from "../accounts/names";
import { engineFetch } from "../budget";
import type { Env } from "../env";
import { repoStub } from "../env";
import { authorizeAs } from "../auth/authorize";
import { mergePullNow } from "./merge";
import type { QueueBody, RepoEvent } from "../events/emit";
import { MAX_FOREIGN_REFS } from "../issues/store";
import type { Kind } from "../registry";
import { forkDeleted, forkPushOf, syncForkPulls } from "./forks";
import type { Owners } from "./owners";
import { REF_PATHS } from "../overlap/store";
import { type BuildResult, headCommit, type QueueStep } from "./queue";

/** Commits read per default-branch push (the newest first); more are left unreferenced. */
export const MAX_PUSH_COMMITS = 100;

type PushPayload = {
  ref?: string;
  before?: string;
  after?: string;
  created?: boolean;
  deleted?: boolean;
  default_branch?: string | null;
};
type Source = {
  type: string;
  number: number;
  title: string;
  pull: boolean;
  repo: string;
};

const actorOf = (e: RepoEvent, repo: string) => ({
  repo,
  name: e.actor.login,
  kind: e.actor.kind as Kind,
  ...(e.actor.id ? { id: e.actor.id } : {}),
});

export async function collabConsumer(
  batch: MessageBatch<QueueBody>,
  env: Env,
): Promise<void> {
  for (const msg of batch.messages) {
    try {
      await handle(env, msg.body);
      msg.ack();
    } catch (e) {
      console.error(`collab queue: ${(e as Error).message}`);
      msg.retry();
    }
  }
}

async function handle(env: Env, b: QueueBody): Promise<void> {
  if (b.type === "githost.state") return;
  const e = b as RepoEvent;
  if (e.type === "push") {
    const p = e.payload as PushPayload;
    if (
      !p.created &&
      !p.deleted &&
      p.default_branch &&
      p.ref === `refs/heads/${p.default_branch}`
    )
      await commitRefs(env, e, p);
    const fork = forkPushOf(e);
    if (fork) await syncForkPulls(env, fork);
  } else if (e.type === "pull_request") {
    await codeOwners(env, e);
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
  if (!rn || !p.before || !p.after) return;
  const stub = repoStub(env, rn.full);
  const s = await stub.stateFor([]); // key and packs only
  if (!s.key) return;
  const pr = await stub.mergedPullAt(p.after);
  const res = await engineFetch(env, `${env.ENGINE_URL}/repos/${s.key}/log`, {
    method: "POST",
    headers: {
      "x-githost-secret": env.INTERNAL_SECRET ?? "",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      packs: s.packs,
      start: pr ? [p.after, pr.head] : [p.after],
      hide: [p.before],
      limit: MAX_PUSH_COMMITS,
    }),
  });
  if (!res.ok) throw new Error(`engine log: ${res.status}`);
  const log = (await res.json()) as { oid: string; message: string }[];
  // Oldest first, so a later "Fixes" sees the issue as its earlier commits left it.
  const commits = log
    .filter((c) => c.message.includes("#"))
    .reverse()
    .map((c) => ({ oid: c.oid, message: c.message.slice(0, 4000) }));
  if (!commits.length) return;
  const r = await stub.collab(actorOf(e, rn.handle), {
    op: "commitRefs",
    commits,
    ...(pr ? { via: { pull: pr.number, commit: p.after } } : {}),
  });
  if ("error" in r)
    console.error(`commit references in ${rn.full}: ${r.error}`);
}

/** A pull request's head is new: compute its code owners and its paths (no merge dry run) and note them. 2 subrequests (DO state, engine) + 1 DO note. */
async function codeOwners(env: Env, e: RepoEvent): Promise<void> {
  const p = e.payload as {
    number?: number;
    pull_request?: { head?: { sha?: string }; base?: { ref?: string } };
  };
  const rn = parseRepo(e.repo.full_name);
  const head = p.pull_request?.head?.sha;
  const base = p.pull_request?.base?.ref;
  if (!rn || !p.number || !head || !base) return;
  const stub = repoStub(env, rn.full);
  const s = await stub.stateFor([`refs/heads/${base}`]);
  const tip = s.refs.find((r) => r.name === `refs/heads/${base}`)?.oid;
  if (!s.key || !tip) return;
  const res = await engineFetch(
    env,
    `${env.ENGINE_URL}/repos/${s.key}/mergeability`,
    {
      method: "POST",
      headers: {
        "x-githost-secret": env.INTERNAL_SECRET ?? "",
        "content-type": "application/json",
      },
      // `paths`: the pull request's own paths, merge-base(base, head)..head, for overlap: measured
      // against the base it states, in the same tree diff as its code owners (overlap/store.ts measure).
      body: JSON.stringify({
        packs: s.packs,
        ours: tip,
        theirs: head,
        methods: [],
        owners: true,
        paths: REF_PATHS,
      }),
    },
  );
  if (!res.ok) throw new Error(`engine mergeability: ${res.status}`);
  const out = (await res.json()) as {
    owners?: Owners;
    paths?: { paths: string[]; truncated: boolean };
  };
  if (out.owners || out.paths)
    await stub.noteCheck(
      p.number,
      {
        head,
        tip,
        mergeable: "unknown",
        conflicts: null,
        size: null,
        ...(out.owners ? { owners: out.owners } : {}),
      },
      out.paths?.paths,
    );
}

/**
 * One merge queue step (pulls/queue.ts). Every DO half checks the entry's generation, so a
 * step that's stale (the queue moved on) or delivered twice does nothing.
 * - build: queueBuildJob 1, engine merge 1, queueBuilt 1 = 3. On an engine failure, queueBuilt
 *   counts the attempt and the message is retried (each delivery is its own invocation).
 * - land: queueLandJob 1 ‖ the enqueuer's grants 3, then queueLand 1 = 5.
 * - enqueue: queueStepEnqueue 1. tick: queueTick 1.
 */
async function queueStep(env: Env, e: RepoEvent): Promise<void> {
  const p = e.payload as QueueStep;
  const rn = parseRepo(e.repo.full_name);
  if (!rn) return;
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
      authorizeAs(env, { login: e.actor.login, id: e.actor.id || null }, rn),
    ]);
    if (!job) return;
    const r = await stub.queueLand(
      p.number,
      p.gen,
      auth.can("pulls:merge", job.base).ok,
    );
    if ("error" in r)
      throw new Error(`merge queue land ${rn.full}#${p.number}: ${r.error}`);
    return;
  }
  const job = await stub.queueBuildJob(p.number, p.gen);
  if (!job) return;
  let result: BuildResult;
  let pack: { key: string; objects: number; bytes: number } | null = null;
  try {
    const res = await engineFetch(
      env,
      `${env.ENGINE_URL}/repos/${job.key}/merge`,
      {
        method: "POST",
        headers: {
          "x-githost-secret": env.INTERNAL_SECRET ?? "",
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
          name: job.enqueuer.name,
          email: `${job.enqueuer.name}@githost`,
          author: { name: job.author, email: `${job.author}@githost` },
        }),
      },
    );
    const v = (await res.json()) as {
      method?: string;
      oid?: string | null;
      conflicts?: string[];
      pack?: typeof pack;
      commit?: Parameters<typeof headCommit>[0];
      error?: string;
      reason?: string;
    };
    if (!res.ok)
      result = {
        ok: false,
        error: v.reason ?? v.error ?? `engine: ${res.status}`,
      };
    else if (v.method === "conflict")
      result = { ok: false, conflicts: v.conflicts ?? [] };
    else if (!v.oid) result = { ok: false, error: "engine: no commit" };
    else {
      result = { ok: true, oid: v.oid, commit: headCommit(v.commit, v.oid) };
      pack = v.pack ?? null;
    }
  } catch (err) {
    result = { ok: false, error: (err as Error).message };
  }
  const r = await stub.queueBuilt(p.number, p.gen, result, pack);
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
  const p = e.payload as {
    source?: Source;
    refs?: { repo: string | null; number: number }[];
  };
  if (!p.source) return;
  for (const ref of (p.refs ?? []).slice(0, MAX_FOREIGN_REFS)) {
    const rn = ref.repo ? parseRepo(ref.repo) : null;
    if (!rn) continue;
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
  const p = e.payload as {
    number?: number;
    head?: string;
    tip?: string;
    id?: number | null;
  };
  const rn = parseRepo(e.repo.full_name);
  if (!rn || !p.number || !p.head) return;
  const stub = repoStub(env, rn.full);
  const login = e.actor.login;
  const [job, auth] = await Promise.all([
    stub.autoMergeJob(p.number),
    authorizeAs(env, { login, id: p.id ?? null }, rn),
  ]);
  // Gone, merged, closed, disabled, re-enabled by someone else, or a newer head: nothing to do.
  if (
    !job ||
    job.auto.by.toLowerCase() !== login.toLowerCase() ||
    (job.auto.id ?? null) !== (p.id ?? null) ||
    job.pull.head !== p.head
  )
    return;
  const actor = {
    repo: rn.handle,
    name: job.auto.by,
    kind: job.auto.byKind,
    ...(job.auto.id != null ? { id: job.auto.id } : {}),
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
    { name: job.auto.by, admin: auth.can("members:admin").ok, auto: true },
    {
      pull: job.pull,
      method: job.auto.method,
      title: job.auto.title,
      message: job.auto.message,
    },
  );
  if (!out.ok) {
    console.log(
      `auto-merge ${rn.full}#${p.number}: not merged (${out.status} ${out.message})`,
    );
    // Blocked: the Repo DO already cleared the due mark (prepareMerge, merge). A conflict or an
    // unsupported method won't change until the head or base does, which queues it again. Only an
    // engine failure (before addPack and merge) needs saying, so a later trigger may retry.
    if (out.status >= 500)
      await stub.autoMergeMissed(p.number, `${p.head}:${p.tip}`);
  }
}
