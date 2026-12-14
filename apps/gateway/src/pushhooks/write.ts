// Push hooks on the host's own commits (program project/hooks notebooks/write-routes.md): what a
// write route (Repo.commitFiles: the files and contents API, MCP, the web, conversations) is about
// to put on a branch is judged as a push of it would be, by the same judge() over the same engine
// change lists (crates/engine api.rs push-hooks, the code receive-pack runs in its check).
// Subrequests: none when nothing could match (writeJudged false); else one engine call, plus what
// judge() makes (one Loader call when a hook matches). Fixed per commit.
import { engineFetch } from "../budget";
import type { Env } from "../env";
import { registrationProblem } from "./check";
import {
  BUILTIN,
  HOOKS_ADMIN_ONLY,
  judge,
  judged,
  refMatches,
  specHeader,
} from "./push";
import type { Registering } from "./store";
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
  // One that fails its checks is judged, so judge() refuses for it (an admin's way out stands).
  if (registrationProblem(reg) !== null) return true;
  if (reg.builtins[BUILTIN] !== null) return true;
  return reg.hooks.some(
    (h) =>
      h.event === "push" &&
      (h.ref === null || h.ref.some((p) => refMatches(p, ref))),
  );
}

/** What a merge's engine call carries for the push hooks (crates/engine api.rs merge_hooks). */
export interface MergeHooks {
  reg: Registration | null;
  ref: string;
  spec?: string | undefined;
  /** The default branch, and its tip when it has one: [ref] or [ref, tip]. */
  head?: string[] | undefined;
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
  /**
   * The route checked the commit's paths against the writer's path grants and the writer is
   * path-limited: a change to the hooks is one a grant naming .githost/ allows (as git.ts).
   */
  hooksGranted: boolean;
  /**
   * For a route that checks no path grants: why a change to the hooks through it is an admin's,
   * and what to do instead, said under the refusal. null: the route checks them.
   */
  adminOnly: string | null;
  bundleCode: (bundle: string) => Promise<string>;
  /** Admit and count a registering commit (push.ts JudgeInput). */
  registering: () => Promise<Registering>;
}

export interface WriteVerdict {
  /** git's `remote:` lines for the refusal, joined: the caller's 422 message. null: go ahead. */
  refused: string | null;
  /** Runs to record and the registration to write, with the commit's CAS (Repo.push). */
  write: PushHooksWrite | undefined;
}

/**
 * Judge one commit a write route is about to land, as receive-pack judges a pushed ref. `given`:
 * the engine's answer when the call that made the commit already carried it (a merge's); else one
 * engine call here.
 */
export async function judgeWrite(
  x: WriteInput,
  given?: EngineHooks & { error?: string | undefined },
): Promise<WriteVerdict> {
  const { ref } = x.update;
  if (given?.error !== undefined)
    return {
      refused: `githost refused ${ref}:\n  the hooks couldn't read this commit's changes (${given.error}); try again`,
      write: undefined,
    };
  const engine = given ?? (await fetchAnswer(x));
  if (typeof engine === "string")
    return {
      refused: `githost refused ${ref}:\n  the hooks couldn't read this commit's changes (${engine}); try again`,
      write: undefined,
    };
  const hooked = await judge({
    env: x.env,
    repoKey: x.repoKey,
    reg: x.reg,
    engine,
    updates: [x.update],
    pusher: x.pusher,
    admin: x.admin,
    hooksGranted: x.hooksGranted,
    skip: false,
    bundleCode: x.bundleCode,
    registering: x.registering,
  });
  const why =
    x.adminOnly !== null && hooked.refused.get(ref) === HOOKS_ADMIN_ONLY
      ? [`  ${x.adminOnly}`]
      : [];
  return {
    refused:
      hooked.refused.size > 0 ? [...hooked.lines, ...why].join("\n") : null,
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

/** The engine's push-hooks answer for `x.update`, or why there is none (fail closed). */
async function fetchAnswer(x: WriteInput): Promise<EngineHooks | string> {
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
  if (!res.ok)
    return res
      .json<{ error?: string }>()
      .then((j) => j.error ?? String(res.status))
      .catch(() => String(res.status));
  return res.json<EngineHooks>();
}
