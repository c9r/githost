// The search queue's consumer. Per `{repo}` message, at most 7 subrequests: the code index
// (Search DO manifest, Repo DO state, engine index, Search DO swap, R2 delete), the repository
// row (Search DO), and the commit walk's first message (queue send). Per `{repo, kind:
// "commits"}`, at most 7: Repo DO state, Search DO walk state, two steps of engine log (a page
// from the walk's frontier) + Search DO insert, and a re-enqueue if the walk isn't done. Per `{repo, kind: "issues"}`, at most 5:
// Search DO cursor (+ a restart for a full reindex), one Repo DO page of documents, Search DO
// insert, and a re-enqueue if there's more. Batches hold at most 2 messages (wrangler.jsonc), so
// an invocation makes at most 14 of its 16.
import { budgetOf, engineFetch } from "../budget";
import { repoStub } from "../env";
import type { EngineCommit } from "./meta";
import { fullOf, ownerOf } from "./names";
import { repoFullName } from "./seam";
import type { CommitWalk, Manifest, Segment } from "./do";
import { type IndexMessage, type SearchMessage, work } from "./message";
import { type SearchEnv, searchStub } from "./seam";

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

/** Index `repo`'s code at its current default-branch tip, if the index isn't there already. */
export async function indexRepo(env: SearchEnv, repo: string): Promise<{ outcome: IndexOutcome; st: RepoState }> {
  const search = searchStub(env);
  const [m, st] = await Promise.all([search.manifest(repo) as Promise<Manifest | null>, repoStub(env, repoFullName(repo)).stateFor([])]);
  const tip = tipOf(st);
  if (!tip) return { outcome: "empty", st };
  if (m?.indexed === tip) return { outcome: "current", st };
  const res = await engineFetch(env, `${env.ENGINE_URL}/repos/${encodeURIComponent(st.key ?? repo)}/search/index`, {
    method: "POST",
    headers: { "x-githost-secret": env.INTERNAL_SECRET ?? "", "content-type": "application/json" },
    body: JSON.stringify({
      packs: st.packs,
      base: m?.indexed ?? null,
      target: tip,
      segments: m?.segments ?? [],
      // Segments live under the repository's storage key, as its packs do (renames move nothing).
      prefix: `search/${st.key ?? repo}/${Date.now()}-${crypto.randomUUID()}`,
    }),
  });
  // An engine without the search routes (404): nothing to do until it has them.
  if (res.status === 404) return (await res.body?.cancel(), { outcome: "empty", st });
  if (!res.ok) throw new Error(`engine index ${repo}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const out = (await res.json()) as IndexResult;
  const before = new Set((m?.segments ?? []).map((s) => s.key));
  const fresh = out.segments.map((s) => s.key).filter((k) => !before.has(k));
  // The invocation's subrequests so far, counting the swap, kept for GET /api/v3/search/index.
  const stats = { ...(out.stats ?? {}), subrequests: (budgetOf(env)?.used ?? 0) + 1 };
  const r = await search.swap(repo, m?.indexed ?? null, { indexed: out.indexed, segments: out.segments, stats }, out.drop, fresh);
  if (r.garbage.length) await env.PACKS.delete(r.garbage);
  return { outcome: r.swapped ? "indexed" : "raced", st };
}

/** Code, then the repository row; start the commit walk if there's a branch. */
async function indexAll(env: SearchEnv, repo: string, at: number): Promise<IndexOutcome> {
  const { outcome, st } = await indexRepo(env, repo);
  const tip = tipOf(st);
  await searchStub(env).upsertRepo({
    repo, owner: ownerOf(repo).toLowerCase(), name: fullOf(repo).split("/")[1], description: null,
    default_branch: st.head ? st.head.replace(/^refs\/heads\//, "") : null,
    created_at: at, pushed_at: tip ? at : null,
  });
  if (tip) await env.SEARCH_INDEX?.send({ repo, kind: "commits" });
  return outcome;
}

/**
 * Up to LOG_PAGES steps of the commit walk; re-enqueue if not done. A walk goes from a tip to
 * the commits already indexed, a page at a time from its frontier (Search.addCommitPage), so
 * each step costs one page whatever the depth, and indexing N commits costs N/LOG_PAGE steps.
 * A walk in progress finishes before the next starts at the new tip, so a push mid-walk adds
 * one walk over just its new commits. A force push walks the new tip down to the commits it
 * shares with what's indexed; commits that left the branch stay searchable (their objects stay
 * readable: nothing prunes them). An index the earlier walker left (it paged down from the tip
 * and could stop early) is deleted a page a step first, then walked afresh.
 */
export async function walkCommits(env: SearchEnv, repo: string): Promise<void> {
  const search = searchStub(env);
  const [st, walk0] = await Promise.all([repoStub(env, repoFullName(repo)).stateFor([]), search.commitWalk(repo)]);
  const tip = tipOf(st);
  let walk = walk0 as CommitWalk;
  for (let i = 0; i < LOG_PAGES; i++) {
    // The earlier walker's index (no closure under ancestry): delete it a page a step, then walk.
    if (walk.legacy) {
      walk = await search.resetCommitWalk(repo);
      continue;
    }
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
    const r = await search.addCommitPage(repo, walk.walkTip as string, walk.frontier, page);
    if (!r.ok) return; // another consumer took this step; it carries the walk on
    walk = r.walk;
  }
  await env.SEARCH_INDEX?.send({ repo, kind: "commits" });
}

/**
 * One page of `repo`'s changed issues and pull requests (src/issues/search.ts): the Repo DO's
 * documents after the Search DO's cursor. Returns false if another consumer moved the cursor.
 */
export async function walkIssues(env: SearchEnv, repo: string, full: boolean): Promise<boolean> {
  const search = searchStub(env);
  let from = (await search.issueWalk(repo)) as { seq: number; number: number | null };
  if (full && from.number === null) {
    await search.restartIssues(repo);
    from = { seq: from.seq, number: 0 };
  }
  const page = await repoStub(env, repoFullName(repo)).searchIssues(from.seq, from.number);
  const ok = await search.addIssuePage(repo, from, page.docs, { seq: page.seq, number: page.next });
  if (ok && page.more) await env.SEARCH_INDEX?.send({ repo, kind: "issues" });
  return ok;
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
    const key = `${w.kind === "commits" ? "c" : w.kind === "issues" ? "i" : w.kind === "deleted" ? "d" : "r"}:${w.repo}`;
    byRepo.set(key, [...(byRepo.get(key) ?? []), { m, w }]);
  }
  for (const [key, items] of byRepo) {
    const repo = key.slice(2);
    const msgs = items.map((i) => i.m);
    try {
      if (key.startsWith("i:")) {
        const full = items.some((i) => i.w.full === true);
        const ok = await walkIssues(env, repo, full);
        for (const m of msgs) ok ? m.ack() : m.retry({ delaySeconds: 1 });
        continue;
      }
      if (key.startsWith("d:")) {
        // A deleted repository: one Search DO call per page, and a re-enqueue while rows remain.
        if (await searchStub(env).dropRepo(repo)) await env.SEARCH_INDEX?.send({ repo, kind: "deleted" });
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
