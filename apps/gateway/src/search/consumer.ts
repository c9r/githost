// The search queue's consumer: index each repository's default branch at its current tip.
// Per repository, five subrequests at most: Search DO (manifest), Repo DO (tip and packs),
// the engine's index call, Search DO (compare-and-swap), one R2 batched delete. Batches hold
// at most 2 messages (wrangler.jsonc), so an invocation makes at most 10 of its 16.
import { budgetOf, engineFetch } from "../budget";
import { repoStub } from "../env";
import { repoFullName } from "./seam";
import type { Manifest, Segment } from "./do";
import { type SearchMessage, target } from "./message";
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

/** Index `repo` at its current default-branch tip, if the index isn't there already. */
export async function indexRepo(env: SearchEnv, repo: string): Promise<IndexOutcome> {
  const search = searchStub(env);
  const [m, st] = await Promise.all([search.manifest(repo) as Promise<Manifest | null>, repoStub(env, repoFullName(repo)).state()]);
  const tip = st.head ? st.refs.find((r) => r.name === st.head)?.oid : undefined;
  if (!tip) return "empty";
  if (m?.indexed === tip) return "current";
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
  if (res.status === 404) return (await res.body?.cancel(), "empty");
  if (!res.ok) throw new Error(`engine index ${repo}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const out = (await res.json()) as IndexResult;
  const before = new Set((m?.segments ?? []).map((s) => s.key));
  const fresh = out.segments.map((s) => s.key).filter((k) => !before.has(k));
  // The invocation's subrequests so far, counting the swap, kept for GET /api/v3/search/index.
  const stats = { ...(out.stats ?? {}), subrequests: (budgetOf(env)?.used ?? 0) + 1 };
  const r = await search.swap(repo, m?.indexed ?? null, { indexed: out.indexed, segments: out.segments, stats }, out.drop, fresh);
  if (r.garbage.length) await env.PACKS.delete(r.garbage);
  return r.swapped ? "indexed" : "raced";
}

/**
 * The queue handler: coalesce the batch by repository, index each, retry what failed. Messages
 * are our own `{repo}` or platform's `push` envelopes (src/search/message.ts).
 */
export async function consume(batch: MessageBatch<SearchMessage>, env: SearchEnv): Promise<void> {
  const byRepo = new Map<string, Message<SearchMessage>[]>();
  for (const msg of batch.messages) {
    const repo = target(msg.body);
    if (repo === null) {
      msg.ack();
      continue;
    }
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), msg]);
  }
  for (const [repo, msgs] of byRepo) {
    try {
      const outcome = await indexRepo(env, repo);
      // Lost a race with another indexer: index again from the manifest that won.
      if (outcome === "raced") for (const m of msgs) m.retry({ delaySeconds: 1 });
      else for (const m of msgs) m.ack();
    } catch (e) {
      console.error(`search: ${(e as Error).message}`);
      for (const m of msgs) m.retry({ delaySeconds: 5 });
    }
  }
}
