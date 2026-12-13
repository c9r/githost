// The code stream's engine client: `POST /engine/code/<action>` with `{repo, packs, ...}` in the
// body (crates/engine/src/code.rs). One subrequest per call.
import { engineFetch } from "../budget";
import type { Env, repoStub } from "../env";

export type RepoState = Awaited<
  ReturnType<ReturnType<typeof repoStub>["state"]>
>;

/** Thrown for engine answers a handler maps to its own error shape. */
export class EngineError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function codeEngine(
  env: Env,
  repo: string,
  action: string,
  packs: string[],
  payload: Record<string, unknown>,
): Promise<Response> {
  return engineFetch(env, `${env.ENGINE_URL}/engine/code/${action}`, {
    method: "POST",
    headers: {
      "x-githost-secret": env.INTERNAL_SECRET ?? "",
      "content-type": "application/json",
      "x-githost-repo": repo,
    },
    body: JSON.stringify({ ...payload, repo, packs }),
  });
}

/** JSON from the engine; 4xx become EngineError with the engine's status, the rest 502. */
export async function codeJson<T>(
  env: Env,
  repo: string,
  action: string,
  packs: string[],
  payload: Record<string, unknown>,
): Promise<T> {
  const res = await codeEngine(env, repo, action, packs, payload);
  const v = (await res.json()) as T & { error?: string };
  if (res.status >= 400 && res.status < 500)
    throw new EngineError(res.status, v.error ?? "not found");
  if (!res.ok) throw new EngineError(502, `engine: ${v.error ?? res.status}`);
  return v;
}

const HEX40 = /^[0-9a-f]{40}$/;

/**
 * A ref name, short branch or tag name, or full commit id → the commit id (tags peeled).
 * Null if nothing matches. `ref` null means the default branch.
 */
export function resolveRef(
  s: RepoState,
  ref: string | null,
): { ref: string; oid: string } | null {
  ref ??= s.head;
  if (!ref) return null;
  for (const name of [ref, `refs/heads/${ref}`, `refs/tags/${ref}`]) {
    const r = s.refs.find((x) => x.name === name);
    if (r) return { ref: name, oid: r.peeled ?? r.oid };
  }
  if (HEX40.test(ref)) return { ref, oid: ref };
  // Abbreviated commit ids that a ref points at (refs only: no object lookup here).
  if (/^[0-9a-f]{7,39}$/.test(ref)) {
    const hits = new Set(
      s.refs.map((x) => x.peeled ?? x.oid).filter((o) => o.startsWith(ref!)),
    );
    const [oid] = hits;
    if (hits.size === 1 && oid !== undefined) return { ref, oid };
  }
  return null;
}

/** A short name for archive prefixes and file names: branch or tag name, else 7 hex. */
export function shortRef(ref: string, oid: string): string {
  const n = ref.replace(/^refs\/(heads|tags)\//, "");
  return (n === oid ? oid.slice(0, 7) : n).replace(/[^A-Za-z0-9._-]+/g, "-");
}
