// Merging a pull request: the one path the merge route (PUT …/pulls/:n/merge) and auto-merge
// (pulls/consumer.ts) share, so they can't drift. Fixed subrequests: Repo DO state 1, gate 1,
// engine mergeability ≤1 (strict and not yet known, or code owners pending), Repo DO noteCheck ≤1
// and gate ≤1 after it, engine merge 1, Repo DO addPack ≤1, Repo DO merge 1, which evaluates the gate again inside the transaction that moves the base (≤8).
import { engineFetch } from "../budget";
import type { Env } from "../env";
import type { repoStub } from "../env";
import type { Actor } from "../repo";
import { ZERO_ID } from "../wire";
import type { Blocker, Methods, Who } from "./gate";
import type { Owners } from "./owners";
import type { MergeMethod } from "./store";

export type Stub = ReturnType<typeof repoStub>;

export interface MergeInput {
  pull: { id: number; head: string; target: string; author: string; title: string };
  method: "merge" | "squash" | "rebase";
  title: string | null;
  message: string | null;
}

export type MergeOutcome =
  | { ok: true; sha: string; method: MergeMethod }
  | { ok: false; status: number; message: string; blockers?: Blocker[]; conflicts?: string[] };

type MethodState = { state: string; conflicts: string[]; conflictCommit?: string | null };

async function engine<T>(env: Env, key: string, action: string, payload: Record<string, unknown>): Promise<{ ok: true; v: T } | { ok: false; status: number; message: string }> {
  const res = await engineFetch(env, `${env.ENGINE_URL}/repos/${key}/${action}`, {
    method: "POST",
    headers: { "x-githost-secret": env.INTERNAL_SECRET ?? "", "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const v = (await res.json()) as T & { error?: string; reason?: string };
  if (!res.ok) return { ok: false, status: res.status === 404 || res.status === 409 ? res.status : 502, message: v.reason ?? v.error ?? `engine: ${res.status}` };
  return { ok: true, v };
}

/** Merge `m.pull` as `actor` (who must already be allowed `pulls:merge` on its base). */
export async function mergePullNow(env: Env, stub: Stub, key: string, actor: Actor, who: Who, m: MergeInput): Promise<MergeOutcome> {
  const p = m.pull;
  const s = await stub.state();
  const tip = s.refs.find((r) => r.name === p.target)?.oid ?? null;
  let g = await stub.gate(p.id, who);
  let methods: Methods | null = null;
  // Code owners not yet known for this head and tip (nobody has opened the pull request since):
  // the same dry run computes them; they're noted (and requested) before the gate looks again.
  const ownersPending = !!g?.blockers.some((b) => b.rule === "require_code_owner_reviews" && b.reason === "code owners pending");
  if (((g?.strict && !g.checked) || ownersPending) && tip) {
    const r = await engine<Methods & { owners?: Owners }>(env, key, "mergeability", { packs: s.packs, ours: tip, theirs: p.head, owners: ownersPending });
    if (!r.ok) return r;
    const { owners, ...rest } = r.v;
    methods = rest;
    if (owners) await stub.noteCheck(p.id, { head: p.head, tip, mergeable: "unknown", conflicts: null, size: null, owners });
    g = await stub.gate(p.id, who, methods);
  }
  if (g?.blockers.length) return { ok: false, status: 405, message: "protected branch", blockers: g.blockers };
  let merged: string;
  let done: MergeMethod;
  if (!tip) {
    merged = p.head;
    done = "fast-forward";
  } else {
    const message =
      m.method === "squash"
        ? `${m.title ?? `${p.title} (#${p.id})`}\n\n${m.message ?? ""}`.trimEnd() + "\n"
        : `${m.title ?? `Merge pull request #${p.id}: ${p.title}`}\n\n${m.message ?? `Into ${p.target.replace(/^refs\/heads\//, "")}, merged by ${actor.name}.`}\n`;
    const r = await engine<{ method: string; oid: string | null; conflicts: string[]; pack?: { key: string; objects: number; bytes: number } | null }>(env, key, "merge", {
      packs: s.packs,
      key: `${key}/${Date.now()}-${crypto.randomUUID()}.pack`,
      ours: tip,
      theirs: p.head,
      method: m.method,
      // GitHub's "merge" always makes a merge commit; rebase fast-forwards when it can.
      fastForward: m.method === "rebase",
      message,
      name: actor.name,
      email: `${actor.name}@githost`,
      author: { name: p.author, email: `${p.author}@githost` },
    });
    if (!r.ok) return r;
    const out = r.v;
    if (out.method === "conflict") return { ok: false, status: 405, message: "Pull Request is not mergeable", conflicts: out.conflicts };
    if (m.method !== "merge" && out.method === "merge") return { ok: false, status: 422, message: `merge_method ${m.method} is not supported by this engine yet` };
    if (out.pack?.objects) await stub.addPack(out.pack.key, out.pack.objects, out.pack.bytes, 1, actor.name, undefined, out.oid ? [out.oid] : []);
    merged = out.oid!;
    done = out.method as MergeMethod;
  }
  const res = await stub.merge(actor, p.id, { head: p.head, old: tip ?? ZERO_ID, merged, method: done, requireApproval: false, who, methods });
  if (res.error === "stale") return { ok: false, status: 409, message: "Base branch was modified. Try the merge again." };
  if (res.error === "blocked") return { ok: false, status: 405, message: "protected branch", blockers: res.blockers ?? [] };
  if (res.error) return { ok: false, status: 409, message: "Head branch was modified. Review and try the merge again." };
  return { ok: true, sha: merged, method: done };
}

export type { MethodState };
