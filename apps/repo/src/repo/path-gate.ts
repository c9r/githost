// Path grants on a write (program project/platform issues/path-grants.md), ported from the gateway's
// auth/can.ts (pathsAllowed, pathsWritable, pathGate). can() answers the caller's PathGate; a write
// whose changed paths it reads (a merge's, a server-side commit's, a push's) checks them with it.
// Pure: no I/O.
import { rank, type Role } from "./actions.ts";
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

/** What judges pushes: an admin's to change, or a path grant's that names it. */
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

/**
 * The hooks rule on the default branch, for a writer who may not change the hooks: a change to
 * `.githost/register.ts` is refused, and so is a change whose paths couldn't be read whole
 * (`complete` false), since it may hold one.
 */
function hooksAllowed(
  changed: readonly string[],
  complete: boolean,
): PathAnswer {
  if (complete && !changed.includes(HOOKS_PATH)) return { ok: true };
  return {
    ok: false,
    status: 403,
    reason: changed.includes(HOOKS_PATH)
      ? `only a repository admin, or a grant naming .githost/, can change the hooks (${HOOKS_PATH})`
      : `this change touches .githost/ and is larger than githost checks at once; only a repository admin, or a grant naming .githost/, can land it`,
    path: HOOKS_PATH,
    source: "the repository's hooks",
  };
}

/**
 * A caller's path check for a write. `limited`: its write is path-limited. `needed(ref)`: whether this
 * write must read its paths at all (a path grant, or the hooks rule on the default branch for a
 * non-admin). `check`: the paths against the scopes, and on the default branch, `.githost/register.ts`
 * an admin's, or a writer's whose own grant names it (grants add, whatever else gives write), or a
 * path-limited writer's whose every limit names it.
 */
interface PathGate {
  readonly limited: boolean;
  /**
   * A grant gives the caller the hooks: its own grant names them, or its write is limited to named
   * paths, so a write its check let through changes only paths its limits all name.
   */
  readonly hooksGranted: boolean;
  /** The limits themselves: a push hands them to the engine, which answers what lies outside. */
  readonly scopes: readonly PathScope[];
  needed(ref: string): boolean;
  check(ref: string, changed: readonly string[], complete: boolean): PathAnswer;
}

/** `grantsHooks`: the caller's own grant names the hooks (the Tenant's `hooks`). */
function pathGate(
  scopes: readonly PathScope[],
  role: Role,
  toDefault: (ref: string) => boolean,
  grantsHooks: boolean,
): PathGate {
  const limited = scopes.length > 0;
  // A limit that only excepts some paths (a job's) names no others, so it gives no one the hooks.
  const named = scopes.some((s) => s.except !== true);
  const admin = rank(role) >= rank("admin");
  return {
    limited,
    hooksGranted: named || grantsHooks,
    scopes,
    needed: (ref) => limited || (toDefault(ref) && !admin),
    check: (ref, changed, complete) => {
      const allowed = pathsAllowed(scopes, changed, complete);
      if (!allowed.ok) return allowed;
      if (
        !named &&
        toDefault(ref) &&
        !admin &&
        !grantsHooks &&
        changed.includes(HOOKS_PATH)
      )
        return hooksAllowed(changed, true);
      return { ok: true };
    },
  };
}

export type { PathScope, PathRefusal, PathAnswer, PathGate };
export {
  HOOKS_PATH,
  JOB_SCOPE,
  engineScopes,
  hooksAllowed,
  pathsAllowed,
  pathGate,
};
