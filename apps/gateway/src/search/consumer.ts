// The search queue's consumer: builds each repository's code index and commit index, which live
// in its own Repo DO (src/search/repo.ts). Per `{repo}` message, at most 7 subrequests: Repo DO
// manifest + state, the Search DO (the repository's row, and its old manifest to adopt; until
// S2/S4), engine index, Repo DO swap, R2 delete, and the commit walk's first message: 7. Per `{repo, kind: "commits"}`, at most 7: Repo DO
// state + walk, two steps of engine log + Repo DO insert, and a re-enqueue if the walk isn't
// done. Batches hold at most 2 messages (wrangler.jsonc), so an invocation makes at most 14 of
// its 16. Issue and pull request text needs no queue: the Repo DO's triggers index it as it's
// written (migrations/search/0001-repo.sql).
import { budgetOf, engineFetch } from "../budget";
import { repoStub } from "../env";
import type { EngineCommit } from "./meta";
import type { CommitWalk, Manifest, Segment } from "./repo";
import { type IndexMessage, type SearchMessage, work } from "./message";
import { fullOf, ownerOf } from "./names";
import { type SearchEnv, repoFullName, searchStub } from "./seam";

export const MAX_BATCH = 2;

/** The engine's answer to `POST /repos/<repo>/search/index` (design.md, "Engine interface"). */
export interface IndexResult {
  indexed: string;
  segments: Segment[];
  drop: string[];
  stats: Record<string, number>;
}

export type IndexOutcome = "current" | "empty" | "indexed" | "raced";
type RepoState = Awaited<ReturnType<ReturnType<typeof repoStub>["state"]>>;

/** Commits per engine `log` page, and pages (steps) per message, of a commit walk. */
export const LOG_PAGE = 500;
export const LOG_PAGES = 2;

// States here come from Repo.stateFor([]): HEAD, its row, packs and key; not every ref.
const tipOf = (st: RepoState) => (st.head ? st.refs.find((r) => r.name === st.head)?.oid : undefined);

/**
 * The Search DO's part of an index run, one call while search moves into the Repo DO: the
 * repository's row for repository search (until it moves to DB_ACCOUNTS repos_fts, S2), and the
 * code manifest the repository had there, adopted as the base of its first index in the Repo DO
 * so nothing is rebuilt and its segments stay referenced. Remove with the Search class
 * (projects/platform/notebooks/search.md, "Removing the Search DO").
 */
async function searchDoPart(env: SearchEnv, repo: string, st: RepoState, at: number): Promise<Manifest | null> {
  if (!env.SEARCH) return null;
  const tip = tipOf(st);
  const old = (await searchStub(env).upsertRepoAndManifest({
    repo, owner: ownerOf(repo).toLowerCase(), name: fullOf(repo).split("/")[1], description: null,
    default_branch: st.head ? st.head.replace(/^refs\/heads\//, "") : null,
    created_at: at, pushed_at: tip ? at : null,
  })) as (Manifest & { repo?: string }) | null;
  return old ? { indexed: old.indexed, segments: old.segments, updatedAt: old.updatedAt, stats: old.stats } : null;
}

/** Index `repo`'s code at its current default-branch tip, if the index isn't there already. */
export async function indexRepo(env: SearchEnv, repo: string, at = Date.now()): Promise<{ outcome: IndexOutcome; st: RepoState }> {
  const stub = repoStub(env, repoFullName(repo));
  const [here, st] = await Promise.all([stub.codeManifest() as Promise<Manifest | null>, stub.stateFor([])]);
  const adopted = await searchDoPart(env, repo, st, at);
  const tip = tipOf(st);
  if (!tip) return { outcome: "empty", st };
  if (here?.indexed === tip) return { outcome: "current", st };
  // Compare-and-swap against what the Repo DO holds (null), whatever base the engine started from.
  const base = here ?? adopted;
  const res = await engineFetch(env, `${env.ENGINE_URL}/repos/${encodeURIComponent(st.key ?? repo)}/search/index`, {
    method: "POST",
    headers: { "x-githost-secret": env.INTERNAL_SECRET ?? "", "content-type": "application/json" },
    body: JSON.stringify({
      packs: st.packs,
      base: base?.indexed ?? null,
      target: tip,
      segments: base?.segments ?? [],
      // Segments live under the repository's storage key, as its packs do (renames move nothing).
      prefix: `search/${st.key ?? repo}/${Date.now()}-${crypto.randomUUID()}`,
    }),
  });
  // An engine without the search routes (404): nothing to do until it has them.
  if (res.status === 404) return (await res.body?.cancel(), { outcome: "empty", st });
  if (!res.ok) throw new Error(`engine index ${repo}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const out = (await res.json()) as IndexResult;
  const before = new Set((base?.segments ?? []).map((s) => s.key));
  const fresh = out.segments.map((s) => s.key).filter((k) => !before.has(k));
  // The invocation's subrequests so far, counting the swap, kept for GET /api/v3/search/index.
  const stats = { ...(out.stats ?? {}), subrequests: (budgetOf(env)?.used ?? 0) + 1 };
  const r = await stub.swapCodeManifest(here?.indexed ?? null, { indexed: out.indexed, segments: out.segments, stats }, out.drop, fresh);
  if (r.garbage.length) await env.PACKS.delete(r.garbage);
  return { outcome: r.swapped ? "indexed" : "raced", st };
}

/** Code (and the repository's row), then start the commit walk if there's a branch. */
async function indexAll(env: SearchEnv, repo: string, at: number): Promise<IndexOutcome> {
  const { outcome, st } = await indexRepo(env, repo, at);
  if (tipOf(st)) await env.SEARCH_INDEX?.send({ repo, kind: "commits" });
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
  let walk = walk0 as CommitWalk;
  for (let i = 0; i < LOG_PAGES; i++) {
    if (!walk.walkTip) {
      if (!tip || tip === walk.indexedTip) return;
      walk = { ...walk, walkTip: tip, frontier: [tip] };
    }
    const res = await engineFetch(env, `${env.ENGINE_URL}/repos/${encodeURIComponent(st.key ?? repo)}/log`, {
      method: "POST",
      headers: { "x-githost-secret": env.INTERNAL_SECRET ?? "", "content-type": "application/json" },
      body: JSON.stringify({ packs: st.packs, start: walk.frontier, limit: LOG_PAGE }),
    });
    if (!res.ok) throw new Error(`engine log ${repo}: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const page = (await res.json()) as EngineCommit[];
    const r = await stub.addCommitPage(walk.walkTip as string, walk.frontier, page);
    if (!r.ok) return; // another consumer took this step; it carries the walk on
    walk = r.walk;
  }
  await env.SEARCH_INDEX?.send({ repo, kind: "commits" });
}

/**
 * The queue handler: coalesce the batch by repository, index each, retry what failed. Messages
 * are our own `{repo}` or platform's `push` envelopes (src/search/message.ts).
 */
export async function consume(batch: MessageBatch<SearchMessage>, env: SearchEnv): Promise<void> {
  const byRepo = new Map<string, { m: Message<SearchMessage>; w: IndexMessage }[]>();
  for (const m of batch.messages) {
    const w = work(m.body);
    if (w === null) {
      m.ack();
      continue;
    }
    const key = `${w.kind === "commits" ? "c" : w.kind === "deleted" ? "d" : "r"}:${w.repo}`;
    byRepo.set(key, [...(byRepo.get(key) ?? []), { m, w }]);
  }
  for (const [key, items] of byRepo) {
    const repo = key.slice(2);
    const msgs = items.map((i) => i.m);
    try {
      if (key.startsWith("d:")) {
        // A deleted repository: its Search DO rows, a page per call, re-enqueued while rows remain
        // (until S2/S4; the Repo DO's own index went with its wipe).
        if (env.SEARCH && (await searchStub(env).dropRepo(repo))) await env.SEARCH_INDEX?.send({ repo, kind: "deleted" });
        for (const m of msgs) m.ack();
        continue;
      }
      if (key.startsWith("c:")) {
        await walkCommits(env, repo);
        for (const m of msgs) m.ack();
        continue;
      }
      const at = Math.max(...items.map((i) => Number(i.w.at) || i.m.timestamp.getTime()));
      const outcome = await indexAll(env, repo, at);
      // Lost a race with another indexer: index again from the manifest that won.
      if (outcome === "raced") for (const m of msgs) m.retry({ delaySeconds: 1 });
      else for (const m of msgs) m.ack();
    } catch (e) {
      console.error(`search: ${(e as Error).message}`);
      for (const m of msgs) m.retry({ delaySeconds: 5 });
    }
  }
}
