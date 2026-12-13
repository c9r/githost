// Merging a pull request: the one path the merge route (PUT …/pulls/:n/merge) and auto-merge
// (pulls/consumer.ts) share, so they can't drift. Fixed subrequests: Repo DO prepareMerge 1 (tip,
// packs, gate), and only when strict checks or code owners aren't known for this head and tip an
// engine dry run 1 and prepareMerge again 1; then the engine's merge 1, Repo DO addPack ≤1, and
// Repo DO merge 1, which evaluates the gate again in the transaction that moves the base. ≤6.
import { engineFetch } from "../budget";
import type { Env } from "../env";
import type { repoStub } from "../env";
import type { Actor } from "../repo";
import { ZERO_ID } from "../wire";
import type { Blocker, Methods, Who } from "./gate";
import type { Owners } from "./owners";
import type { EngineCommit } from "./queue";
import type { MergeMethod } from "./store";

export type Stub = ReturnType<typeof repoStub>;

export interface MergeInput {
  pull: {
    id: number;
    head: string;
    target: string;
    author: string;
    title: string;
  };
  method: "merge" | "squash" | "rebase";
  title: string | null;
  message: string | null;
}

export type MergeOutcome =
  | { ok: true; sha: string; method: MergeMethod }
  | {
      ok: false;
      status: number;
      message: string;
      blockers?: Blocker[];
      conflicts?: string[];
    };

/**
 * The engine's merge answer (engine api.rs `merge`), not a dry run: a conflict (no commit), the
 * base already holding the head or moving to it, or a new commit with its pack and, for a rebase,
 * each replayed commit's new oid.
 */
export type EngineMerge =
  | {
      method: "conflict";
      oid: null;
      conflicts: string[];
      conflictCommit: string | null;
    }
  | {
      method: "up-to-date" | "fast-forward";
      oid: string;
      conflicts: string[];
      commit: EngineCommit;
    }
  | {
      method: "merge" | "squash" | "rebase";
      oid: string;
      conflicts: string[];
      commits: number;
      pack: { key: string; objects: number; bytes: number };
      commit: EngineCommit;
      rewritten: [string, string][];
    };

type MethodState = {
  state: string;
  conflicts: string[];
  conflictCommit?: string | null;
};

async function engine<T>(
  env: Env,
  key: string,
  action: string,
  payload: Record<string, unknown>,
): Promise<
  { ok: true; v: T } | { ok: false; status: number; message: string }
> {
  const res = await engineFetch(
    env,
    `${env.ENGINE_URL}/repos/${key}/${action}`,
    {
      method: "POST",
      headers: {
        "x-githost-secret": env.INTERNAL_SECRET ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    },
  );
  const v = await res.json<
    T & { error?: string | undefined; reason?: string | undefined }
  >();
  if (!res.ok)
    return {
      ok: false,
      // 422: past the engine's caps (a merge base too far back), with what to do.
      status:
        res.status === 404 || res.status === 409 || res.status === 422
          ? res.status
          : 502,
      message: v.reason ?? v.error ?? `engine: ${res.status}`,
    };
  return { ok: true, v };
}

/** Merge `m.pull` as `actor` (who must already be allowed `pulls:merge` on its base). */
export async function mergePullNow(
  env: Env,
  stub: Stub,
  key: string,
  actor: Actor,
  who: Who,
  m: MergeInput,
): Promise<MergeOutcome> {
  const p = m.pull;
  let pre = await stub.prepareMerge(p.id, who, p.head);
  if (pre === null)
    return {
      ok: false,
      status: 409,
      message: "Head branch was modified. Review and try the merge again.",
    };
  let methods: Methods | null = null;
  if (pre.needEngine !== null && pre.tip !== null) {
    // Strict checks or code owners not yet known for this head and tip: one dry run for both,
    // then the Repo DO notes the owners and evaluates the gate again.
    const tip = pre.tip;
    const r = await engine<Methods & { owners?: Owners }>(
      env,
      key,
      "mergeability",
      {
        packs: pre.packs,
        ours: tip,
        theirs: p.head,
        owners: pre.needEngine.owners,
      },
    );
    if (!r.ok) return r;
    const { owners, ...rest } = r.v;
    methods = rest;
    pre = await stub.prepareMerge(p.id, who, p.head, {
      tip,
      methods,
      owners: owners ?? null,
    });
    if (pre === null)
      return {
        ok: false,
        status: 409,
        message: "Head branch was modified. Review and try the merge again.",
      };
  }
  if (pre.gate.blockers.length > 0)
    return {
      ok: false,
      status: 405,
      message: "protected branch",
      blockers: pre.gate.blockers,
    };
  const s = pre;
  const tip = pre.tip;
  let merged: string;
  let done: MergeMethod;
  let rewritten: [string, string][] = [];
  if (tip === null) {
    merged = p.head;
    done = "fast-forward";
  } else {
    const message =
      m.method === "squash"
        ? `${m.title ?? `${p.title} (#${p.id})`}\n\n${m.message ?? ""}`.trimEnd() +
          "\n"
        : `${m.title ?? `Merge pull request #${p.id}: ${p.title}`}\n\n${m.message ?? `Into ${p.target.replace(/^refs\/heads\//, "")}, merged by ${actor.name}.`}\n`;
    const r = await engine<EngineMerge>(env, key, "merge", {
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
      // The host's clock (the ref log's and events'), not the engine machine's.
      now: Math.floor(Date.now() / 1000),
      // Provenance: a squash appends the pull's stored sessions with its commits' trailers.
      ...(m.method === "squash" ? { sessions: s.sessions } : {}),
    });
    if (!r.ok) return r;
    const out = r.v;
    if (out.method === "conflict")
      return {
        ok: false,
        status: 405,
        message: "Pull Request is not mergeable",
        conflicts: out.conflicts,
      };
    if (m.method !== "merge" && out.method === "merge")
      return {
        ok: false,
        status: 422,
        message: `merge_method ${m.method} is not supported by this engine yet`,
      };
    // A rebase's new commits are recorded by stub.merge below, with their originals (provenance).
    if ("pack" in out && out.pack.objects > 0)
      await stub.addPack(
        out.pack.key,
        out.pack.objects,
        out.pack.bytes,
        1,
        actor.name,
        undefined,
        out.method !== "rebase" ? [out.oid] : [],
        actor,
      );
    rewritten = out.method === "rebase" ? out.rewritten : [];
    merged = out.oid;
    done = out.method;
  }
  const res = await stub.merge(actor, p.id, {
    head: p.head,
    old: tip ?? ZERO_ID,
    merged,
    method: done,
    requireApproval: false,
    who,
    methods,
    rewritten,
  });
  if (res.error === "stale")
    return {
      ok: false,
      status: 409,
      message: "Base branch was modified. Try the merge again.",
    };
  if (res.error === "blocked")
    return {
      ok: false,
      status: 405,
      message: "protected branch",
      blockers: res.blockers ?? [],
    };
  if (res.error !== null)
    return {
      ok: false,
      status: 409,
      message: "Head branch was modified. Review and try the merge again.",
    };
  return { ok: true, sha: merged, method: done };
}

export type { MethodState };
