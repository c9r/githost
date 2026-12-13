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
  const v = await res.json<T & { error?: string | undefined }>();
  if (res.status >= 400 && res.status < 500)
    throw new EngineError(res.status, v.error ?? "not found");
  if (!res.ok) throw new EngineError(502, `engine: ${v.error ?? res.status}`);
  return v;
}

const HEX40 = /^[0-9a-f]{40}$/;

/** A ref parameter that names nothing: absent or empty (both mean the default branch). */
export const noRef = (ref: string | null): ref is "" | null =>
  ref === null || ref === "";

/** A response or R2 body is bytes; workers-types leaves the chunk type `any`. */
export const bytesOf = (body: ReadableStream): ReadableStream<Uint8Array> =>
  body as ReadableStream<Uint8Array>;

/**
 * A ref name, short branch or tag name, or full commit id → the commit id (tags peeled).
 * Undefined if nothing matches. `ref` undefined means the default branch.
 */
export function resolveRef(
  s: RepoState,
  ref: string | undefined,
): { ref: string; oid: string } | undefined {
  const want = ref ?? s.head;
  if (noRef(want)) return undefined;
  for (const name of [want, `refs/heads/${want}`, `refs/tags/${want}`]) {
    const r = s.refs.find((x) => x.name === name);
    if (r !== undefined) return { ref: name, oid: r.peeled ?? r.oid };
  }
  if (HEX40.test(want)) return { ref: want, oid: want };
  // Abbreviated commit ids that a ref points at (refs only: no object lookup here).
  if (/^[0-9a-f]{7,39}$/.test(want)) {
    const hits = new Set(
      s.refs.map((x) => x.peeled ?? x.oid).filter((o) => o.startsWith(want)),
    );
    const [oid] = hits;
    if (hits.size === 1 && oid !== undefined) return { ref: want, oid };
  }
  return undefined;
}

/** A short name for archive prefixes and file names: branch or tag name, else 7 hex. */
export function shortRef(ref: string, oid: string): string {
  const n = ref.replace(/^refs\/(heads|tags)\//, "");
  return (n === oid ? oid.slice(0, 7) : n).replace(/[^A-Za-z0-9._-]+/g, "-");
}
