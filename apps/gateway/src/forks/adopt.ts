// Moving objects between repositories of one fork network (code-releases), for collab's pull
// requests from forks and for merge-upstream. One engine call on the target's engine; the
// caller records the returned pack in the target's Repo DO (addPack, or update with `pack`),
// even when its ref update fails, so the target's engine cache never holds a pack its list lacks.
import { engineFetch } from "../budget";
import type { Env } from "../env";
import type { NewPack } from "../repo";

export interface Adopted {
  /** The pack to record in the target (undefined: nothing new). */
  pack: NewPack | undefined;
  /** With `ancestor`: whether it is an ancestor of `head` (if not, nothing was stored). */
  fastForward: boolean;
}

/**
 * Bring everything reachable from `head` in `source` (live packs `sourcePacks`) that the target
 * lacks (bounded by its tips `have`) into `target`, stored in R2 under the target's key.
 * `target` and `source` are storage keys (`r<id>`, RepoRef.key), as the engine and R2 name them.
 */
export async function adopt(
  env: Env,
  a: {
    target: string;
    targetPacks: string[];
    source: string;
    sourcePacks: string[];
    head: string;
    have: string[];
    ancestor?: string;
    agent: string;
  },
): Promise<Adopted> {
  const key = `${a.target}/${Date.now()}-${crypto.randomUUID()}.pack`;
  const res = await engineFetch(
    env,
    `${env.ENGINE_URL}/repos/${a.target}/adopt`,
    {
      method: "POST",
      headers: {
        "x-githost-secret": env.INTERNAL_SECRET ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: a.source,
        from: a.sourcePacks,
        packs: a.targetPacks,
        head: [a.head],
        have: a.have,
        key,
        ancestor: a.ancestor,
      }),
    },
  );
  // The engine's answer (serde JSON): `error` on a refusal, the counts otherwise.
  const v = await res.json<{
    error?: string | undefined;
    objects: number;
    bytes: number;
    duplicates: number;
    commits: string[];
    fastForward: boolean;
  }>();
  if (!res.ok || v.error !== undefined)
    throw new Error(`adopt: ${v.error ?? res.status}`);
  return {
    fastForward: v.fastForward,
    pack:
      v.objects > 0
        ? {
            key,
            objects: v.objects,
            bytes: v.bytes,
            duplicates: v.duplicates,
            agent: a.agent,
            known: a.targetPacks,
            commits: v.commits,
          }
        : undefined,
  };
}
