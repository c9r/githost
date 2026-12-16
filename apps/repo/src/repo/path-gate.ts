// Path grants on a write (program project/platform issues/path-grants.md), ported from the gateway's
// auth/can.ts (pathsAllowed, pathsWritable, pathGate). can() answers the caller's PathGate; a write
// whose changed paths it reads (a merge's, a server-side commit's, a push's) checks them with it.
// Pure: no I/O.
import { inside } from "./paths.ts";

/** A limit on the folders and files a caller may change, and whose it is (for the refusal). */
interface PathScope {
  /** Whose limit this is: "builder-7's grant", "this token", "lead-2's grant (builder-7's creator)". */
  readonly source: string;
  /** Folders (`projects/geocoding/`) and files (`AGENTS.md`). */
  readonly paths: readonly string[];
  /** `paths` are the ones the caller may not change, and it may change every other. */
  readonly except?: boolean;
}

/** A repository's hooks: an ordinary file to everyone but a CI job (JOB_SCOPE). */
const HOOKS_PATH = ".githost/register.ts";

/**
 * A job's limit: as GitHub's GITHUB_TOKEN, it can't create or change a workflow, whatever its
 * `permissions`, so a run can't leave behind a workflow that outlives it. Nor, ours, the hooks that
 * judge pushes, on any branch.
 */
const JOB_SCOPE: PathScope = {
  source: "a workflow's GITHUB_TOKEN",
  paths: [".github/workflows/", HOOKS_PATH],
  except: true,
};

/** The limits as the engine takes them (pathgrant.rs Spec), or null without any. */
function engineScopes(
  scopes: readonly PathScope[],
): { s: string[][]; n?: string[] } | null {
  if (scopes.length === 0) return null;
  const not = scopes.filter((s) => s.except === true).flatMap((s) => s.paths);
  return {
    s: scopes.filter((s) => s.except !== true).map((s) => [...s.paths]),
    ...(not.length > 0 ? { n: not } : {}),
  };
}

/** Whether `sc` lets its caller change `path`. */
function permits(sc: PathScope, path: string): boolean {
  return sc.paths.some((e) => inside(path, e)) !== (sc.except === true);
}

/** A path write's refusal. */
interface PathRefusal {
  readonly ok: false;
  readonly status: 403;
  readonly reason: string;
  /** The first path outside, or null when the change couldn't be read whole. */
  readonly path: string | null;
  readonly source: string;
}

type PathAnswer = { readonly ok: true } | PathRefusal;

/**
 * Whether every changed path lies inside every scope; the first refusal names the path and the scope.
 * `complete` false: the list was capped, so a path-limited writer fails closed.
 */
function pathsAllowed(
  scopes: readonly PathScope[],
  changed: readonly string[],
  complete: boolean,
): PathAnswer {
  const first = scopes[0];
  if (first === undefined) return { ok: true };
  for (const p of changed)
    for (const sc of scopes)
      if (!permits(sc, p))
        return {
          ok: false,
          status: 403,
          reason:
            sc.except === true
              ? `${sc.source} can't create or change ${sc.paths.join(" or ")}; this changes ${p}`
              : `${sc.source} allows writing ${sc.paths.join(", ")} only; this changes ${p}`,
          path: p,
          source: sc.source,
        };
  if (!complete)
    return {
      ok: false,
      status: 403,
      reason: `this change is larger than githost checks against ${first.source} at once; make it smaller`,
      path: null,
      source: first.source,
    };
  return { ok: true };
}

/** A caller's path check for a write: its changed paths against every limit on what it may change. */
interface PathGate {
  /** Its write is path-limited, so a write must read its paths at all. */
  readonly limited: boolean;
  /** The limits themselves: a push hands them to the engine, which answers what lies outside. */
  readonly scopes: readonly PathScope[];
  check(changed: readonly string[], complete: boolean): PathAnswer;
}

function pathGate(scopes: readonly PathScope[]): PathGate {
  return {
    limited: scopes.length > 0,
    scopes,
    check: (changed, complete) => pathsAllowed(scopes, changed, complete),
  };
}

export type { PathScope, PathRefusal, PathAnswer, PathGate };
export { HOOKS_PATH, JOB_SCOPE, engineScopes, pathsAllowed, pathGate };
