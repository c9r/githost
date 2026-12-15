// The search queue's consumer: builds each repository's code index and commit index, which live
// in its own Repo DO (src/search/repo.ts). Per `{repo}` message, at most 6 subrequests: Repo DO
// manifest + state, engine index, Repo DO swap, R2 delete, and the commit walk's first message.
// Per `{repo, kind: "commits"}`, at most 7: Repo DO
// state + walk, two steps of engine log + Repo DO insert, and a re-enqueue if the walk isn't
// done. An invocation takes at most MAX_BATCH (2) repositories, whatever the batch holds (the rest
// come back), so it makes at most 14 of
// its 16. Issue and pull request text needs no queue: the Repo DO's triggers index it as it's
// written (migrations/search/0001-repo.sql).
import type { Message, MessageBatch } from "@cloudflare/workers-types";
import { budgetOf, engineFetch } from "../budget";
import { repoStub } from "../env";
import type { EngineCommit } from "./meta";
import type { Manifest, Segment } from "./repo";
import { type IndexMessage, work } from "./message";
import { type SearchEnv, repoFullName, searchQueue } from "./seam";

export const MAX_BATCH = 2;

/** When to retry a repository whose index the engine is building already. */
export const BUSY_RETRY_S = 60;

/** The engine's answer to `POST /repos/<repo>/search/index` (design.md, "Engine interface"). */
export interface IndexResult {
  indexed: string;
  segments: Segment[];
  drop: string[];
  stats: Record<string, number>;
}

/** `busy`: the engine is building this repository's index already (one build per repository). */
export type IndexOutcome = "busy" | "current" | "empty" | "indexed" | "raced";
type RepoState = Awaited<ReturnType<ReturnType<typeof repoStub>["state"]>>;

/** Commits per engine `log` page, and pages (steps) per message, of a commit walk. */
export const LOG_PAGE = 500;
export const LOG_PAGES = 2;

// States here come from Repo.stateFor([]): HEAD, its row, packs and key; not every ref.
const tipOf = (st: RepoState) =>
  st.head !== null ? st.refs.find((r) => r.name === st.head)?.oid : undefined;

/** Index `repo`'s code at its current default-branch tip, if the index isn't there already. */
export async function indexRepo(
  env: SearchEnv,
  repo: string,
): Promise<{ outcome: IndexOutcome; st: RepoState }> {
  const stub = repoStub(env, repoFullName(repo));
  const [here, st] = await Promise.all([
    stub.codeManifest() as Promise<Manifest | undefined>,
    stub.stateFor([]),
  ]);
  const tip = tipOf(st);
  if (tip === undefined) return { outcome: "empty", st };
  if (here?.indexed === tip) return { outcome: "current", st };
  // Compare-and-swap against what the Repo DO holds; none yet (a new repository, or one indexed
  // only by the Search DO of earlier releases): a full build.
  const base = here;
  const res = await engineFetch(
    env,
    `${env.ENGINE_URL}/repos/${encodeURIComponent(st.key ?? repo)}/search/index`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        packs: st.packs,
        base: base?.indexed ?? null,
        target: tip,
        segments: base?.segments ?? [],
        // Segments live under the repository's storage key, as its packs do (renames move nothing).
        prefix: `search/${st.key ?? repo}/${Date.now()}-${crypto.randomUUID()}`,
      }),
    },
  );
  // An engine without the search routes (404): nothing to do until it has them.
  if (res.status === 404)
    return (await res.body?.cancel(), { outcome: "empty", st });
  // A build of this repository is running: it leaves a manifest the retry starts from.
  if (res.status === 409)
    return (await res.body?.cancel(), { outcome: "busy", st });
  if (!res.ok)
    throw new Error(
      `engine index ${repo}: ${res.status} ${(await res.text()).slice(0, 200)}`,
    );
  const out = await res.json<IndexResult>();
  const before = new Set((base?.segments ?? []).map((s) => s.key));
  const fresh = out.segments.map((s) => s.key).filter((k) => !before.has(k));
  // The invocation's subrequests so far, counting the swap, kept for GET /api/v3/search/index.
  const stats = {
    ...out.stats,
    subrequests: (budgetOf(env)?.used ?? 0) + 1,
  };
  const r = await stub.swapCodeManifest(
    here?.indexed ?? null,
    { indexed: out.indexed, segments: out.segments, stats },
    out.drop,
    fresh,
  );
  if (r.garbage.length > 0) await env.packs.delete(r.garbage);
  return { outcome: r.swapped ? "indexed" : "raced", st };
}

/** Code, then start the commit walk if there's a branch. */
async function indexAll(env: SearchEnv, repo: string): Promise<IndexOutcome> {
  const { outcome, st } = await indexRepo(env, repo);
  if (tipOf(st) !== undefined)
    await searchQueue(env)?.send({ repo, kind: "commits" });
  return outcome;
}

/**
 * Up to LOG_PAGES steps of the commit walk; re-enqueue if not done. A walk goes from a tip to
 * the commits already indexed, a page at a time from its frontier (Repo.addCommitPage), so each
 * step costs one page whatever the depth, and indexing N commits costs N/LOG_PAGE steps. A walk
 * in progress finishes before the next starts at the new tip, so a push mid-walk adds one walk
 * over just its new commits. A force push walks the new tip down to the commits it shares with
 * what's indexed; commits that left the branch stay searchable.
 */
export async function walkCommits(env: SearchEnv, repo: string): Promise<void> {
  const stub = repoStub(env, repoFullName(repo));
  const [st, walk0] = await Promise.all([stub.stateFor([]), stub.commitWalk()]);
  const tip = tipOf(st);
  let walk = walk0;
  for (let i = 0; i < LOG_PAGES; i++) {
    let walkTip = walk.walkTip;
    if (walkTip === null) {
      if (tip === undefined || tip === walk.indexedTip) return;
      walkTip = tip;
      walk = { ...walk, walkTip, frontier: [tip] };
    }
    const res = await engineFetch(
      env,
      `${env.ENGINE_URL}/repos/${encodeURIComponent(st.key ?? repo)}/log`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          packs: st.packs,
          start: walk.frontier,
          limit: LOG_PAGE,
        }),
      },
    );
    if (!res.ok)
      throw new Error(
        `engine log ${repo}: ${res.status} ${(await res.text()).slice(0, 200)}`,
      );
    const page = await res.json<EngineCommit[]>();
    const r = await stub.addCommitPage(walkTip, walk.frontier, page);
    if (!r.ok) return; // another consumer took this step; it carries the walk on
    walk = r.walk;
  }
  await searchQueue(env)?.send({ repo, kind: "commits" });
}

/**
 * The queue handler: coalesce the batch by repository, index each, retry what failed. Messages
 * are our own `{repo}` or platform's `push` envelopes (src/search/message.ts).
 */
export async function consume(
  batch: MessageBatch<unknown>,
  env: SearchEnv,
): Promise<void> {
  const byRepo = new Map<string, { m: Message<unknown>; w: IndexMessage }[]>();
  for (const m of batch.messages) {
    const w = work(m.body);
    if (w === null) {
      m.ack();
      continue;
    }
    const key = `${w.kind === "commits" ? "c" : "r"}:${w.repo}`;
    byRepo.set(key, [...(byRepo.get(key) ?? []), { m, w }]);
  }
  // MAX_BATCH pieces of work an invocation, whatever the batch size: the rest come back.
  for (const [, items] of [...byRepo].slice(MAX_BATCH))
    for (const { m } of items) m.retry();
  for (const [key, items] of [...byRepo].slice(0, MAX_BATCH)) {
    const repo = key.slice(2);
    const msgs = items.map((i) => i.m);
    try {
      if (key.startsWith("c:")) {
        await walkCommits(env, repo);
        for (const m of msgs) m.ack();
        continue;
      }
      const outcome = await indexAll(env, repo);
      // Lost a race with another indexer: index again from the manifest that won.
      if (outcome === "raced")
        for (const m of msgs) m.retry({ delaySeconds: 1 });
      // The engine is building this repository's index: come back once that build is likely done,
      // rather than queue another behind it.
      else if (outcome === "busy")
        for (const m of msgs) m.retry({ delaySeconds: BUSY_RETRY_S });
      else for (const m of msgs) m.ack();
    } catch (e) {
      console.error(`search: ${(e as Error).message}`);
      for (const m of msgs) m.retry({ delaySeconds: 5 });
    }
  }
}
