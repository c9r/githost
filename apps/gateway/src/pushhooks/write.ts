// Push hooks on the host's own commits (program project/hooks notebooks/write-routes.md): what a
// write route (Repo.commitFiles: the files and contents API, MCP, the web, conversations) is about
// to put on a branch is judged as a push of it would be, by the same judge() over the same engine
// change lists (crates/engine api.rs push-hooks, the code receive-pack runs in its check).
// Subrequests: none when nothing could match (writeJudged false); else one engine call, plus what
// judge() makes (one Loader call when a hook matches). Fixed per commit.
import { engineFetch } from "../budget";
import type { Env } from "../env";
import { BUILTIN, judge, judged, refMatches, specHeader } from "./push";
import type { EngineHooks, PushHooksWrite, Registration } from "./types";

const GITHOST_DIR = ".githost";

/**
 * Whether a commit to `ref` touching `paths` needs judging: a registered hook's ref pattern or a
 * built-in covers the ref, or it changes `.githost/` on the default branch (`head`; undefined: the
 * repository has none yet, so this commit's branch becomes it), which may register hooks.
 */
export function writeJudged(
  reg: Registration | null,
  ref: string,
  head: string | undefined,
  paths: readonly string[],
): boolean {
  if (!judged(ref)) return false;
  const onDefault = head === undefined || head === ref;
  if (
    onDefault &&
    paths.some((p) => p === GITHOST_DIR || p.startsWith(`${GITHOST_DIR}/`))
  )
    return true;
  if (reg === null) return false;
  if (reg.builtins[BUILTIN] !== null) return true;
  return reg.hooks.some(
    (h) => h.ref === null || h.ref.some((p) => refMatches(p, ref)),
  );
}

export interface WriteInput {
  env: Env;
  /** The repository's storage key: the engine's path, and the Loader's isolate id. */
  repoKey: string;
  reg: Registration | null;
  /** Every live pack, and the commit's own (stored before judging, so the engine reads it). */
  packs: string[];
  update: { ref: string; old: string; new: string };
  /** The default branch and its tip (ZERO_ID: unborn), or null when the repository has none. */
  head: { ref: string; oid: string } | null;
  pusher: { name: string; kind: string };
  admin: boolean;
  bundleCode: (bundle: string) => Promise<string>;
}

export interface WriteVerdict {
  /** git's `remote:` lines for the refusal, joined: the caller's 422 message. null: go ahead. */
  refused: string | null;
  /** Runs to record and the registration to write, with the commit's CAS (Repo.push). */
  write: PushHooksWrite | undefined;
}

/** Judge one commit a write route is about to land, as receive-pack judges a pushed ref. */
export async function judgeWrite(x: WriteInput): Promise<WriteVerdict> {
  const { ref } = x.update;
  const res = await engineFetch(
    x.env,
    `${x.env.ENGINE_URL}/repos/${x.repoKey}/push-hooks`,
    {
      method: "POST",
      headers: {
        "x-githost-secret": x.env.INTERNAL_SECRET ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        packs: x.packs,
        ...(x.reg !== null ? { spec: specHeader(x.reg) } : {}),
        commands: [[ref, x.update.old, x.update.new]],
        ...(x.head === null
          ? {}
          : {
              head: [
                x.head.ref,
                ...(/^0+$/.test(x.head.oid) ? [] : [x.head.oid]),
              ],
            }),
      }),
    },
  );
  if (!res.ok) {
    // Fail closed: the hooks can't judge what they can't see.
    const why = await res
      .json<{ error?: string }>()
      .then((j) => j.error ?? String(res.status))
      .catch(() => String(res.status));
    return {
      refused: `githost refused ${ref}:\n  the hooks couldn't read this commit's changes (${why}); try again`,
      write: undefined,
    };
  }
  const engine = await res.json<EngineHooks>();
  const hooked = await judge({
    env: x.env,
    repoKey: x.repoKey,
    reg: x.reg,
    engine,
    updates: [x.update],
    pusher: x.pusher,
    admin: x.admin,
    skip: false,
    bundleCode: x.bundleCode,
  });
  return {
    refused: hooked.refused.size > 0 ? hooked.lines.join("\n") : null,
    write:
      hooked.runs.length > 0 || hooked.registration !== undefined
        ? {
            agent: x.pusher.name,
            runs: hooked.runs,
            registration: hooked.registration,
          }
        : undefined,
  };
}
