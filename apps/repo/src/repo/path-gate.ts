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
  /**
   * Set when a permission would lift this limit (a token's or grant's `workflows: write`): the
   * refusal names it, says who can give it, and carries `accepted` for GitHub's header.
   */
  readonly needs?: PathNeeds;
}

/** The permission a limit stands for, and what to do about it. */
interface PathNeeds {
  /** GitHub's X-Accepted-GitHub-Permissions value: `workflows=write`. */
  readonly accepted: string;
  /** The permission in words: `workflows: write`. */
  readonly permission: string;
  /** Who can give it: `create a token with workflows: write`. */
  readonly hint: string;
  /** Which refusal it is: a token's (`token_limit`) or an agent grant's (`agent_grant`). */
  readonly code: "token_limit" | "agent_grant";
}

/** A repository's hooks, which judge its pushes. */
const HOOKS_PATH = ".githost/register.ts";

/**
 * What runs with a repository's secrets: workflows, in GitHub's folder and ours, and the hooks.
 * Changing one takes `workflows: write` on a fine-grained token or an agent's grant (GitHub's rule
 * for workflows; ours for the hooks), and a CI job's token can't at all. A person's role and a full
 * credential are unchanged.
 */
const WORKFLOW_PATHS: readonly string[] = [
  ".github/workflows/",
  ".githost/workflows/",
  HOOKS_PATH,
];

/**
 * A repository's own settings in a file, `.githost/config` (where its record lives, whether agents'
 * transcripts are kept): policy, as a repository's settings are on GitHub. Changing it takes
 * `administration: write` on a token or an agent's grant.
 */
const CONFIG_PATH = ".githost/config";

/**
 * A job's limit: as GitHub's GITHUB_TOKEN, it can't create or change a workflow, whatever its
 * `permissions`, so a run can't leave behind a workflow that outlives it. Nor, ours, the hooks that
 * judge pushes, on any branch, nor the repository's settings: a job's token never
 * carries `administration`, as GitHub's can't change them.
 */
const JOB_SCOPE: PathScope = {
  source: "a workflow's GITHUB_TOKEN",
  paths: [...WORKFLOW_PATHS, CONFIG_PATH],
  except: true,
};

/** The same limit on a repository's mods: none lands another, or changes what the repository allows. */
const MODS_SCOPE: PathScope = { ...JOB_SCOPE, source: "a repository's mods" };

/** The permissions a narrowed credential needs to change some paths, and those paths. */
type HeldBy = "workflows" | "administration";
const HELD_PATHS: Readonly<Record<HeldBy, readonly string[]>> = {
  workflows: WORKFLOW_PATHS,
  administration: [CONFIG_PATH],
};

/**
 * The limit on a token (`by` "token") or an agent's grant ("grant") without `permission: write`:
 * it may change everything but that permission's paths. `source` names whose limit it is.
 */
function heldScope(
  permission: HeldBy,
  source: string,
  by: "token" | "grant",
): PathScope {
  return {
    source,
    paths: HELD_PATHS[permission],
    except: true,
    needs: {
      accepted: permission + "=write",
      permission: permission + ": write",
      hint:
        by === "token"
          ? `create a token with ${permission}: write`
          : `the agent's creator can give its grant ${permission}: write`,
      code: by === "token" ? "token_limit" : "agent_grant",
    },
  };
}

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
  /** The refusal's code, and GitHub's header value, when a permission would lift the limit. */
  readonly code?: PathNeeds["code"];
  readonly accepted?: string;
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
            sc.needs !== undefined
              ? `${sc.source} lacks ${sc.needs.permission}, which changing ${p} takes (${sc.needs.hint})`
              : sc.except === true
                ? `${sc.source} can't create or change ${sc.paths.join(" or ")}; this changes ${p}`
                : `${sc.source} allows writing ${sc.paths.join(", ")} only; this changes ${p}`,
          path: p,
          source: sc.source,
          ...needsOf(sc),
        };
  if (!complete) {
    // Unread paths may be any: the limits a permission would lift say what would.
    const lifted = scopes.filter((sc) => sc.needs !== undefined);
    const lead = lifted[0];
    const hints = [...new Set(lifted.map((sc) => sc.needs?.hint ?? ""))].join(
      "; ",
    );
    return {
      ok: false,
      status: 403,
      reason:
        lead !== undefined && scopes.every((sc) => sc.except === true)
          ? `this change is larger than githost checks at once, so it can't tell whether it changes ${[...new Set(lifted.flatMap((sc) => sc.paths))].join(" or ")}, which ${lead.source} may not (${hints}, or make it smaller)`
          : `this change is larger than githost checks against ${first.source} at once; make it smaller`,
      path: null,
      source: first.source,
      ...(lead === undefined
        ? {}
        : {
            ...needsOf(lead),
            accepted: [
              ...new Set(lifted.map((sc) => sc.needs?.accepted ?? "")),
            ].join(","),
          }),
    };
  }
  return { ok: true };
}

/** A refusal's code and header value from a limit a permission would lift. */
function needsOf(sc: PathScope): {
  code?: PathNeeds["code"];
  accepted?: string;
} {
  return sc.needs === undefined
    ? {}
    : { code: sc.needs.code, accepted: sc.needs.accepted };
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

export type { HeldBy, PathNeeds, PathScope, PathRefusal, PathAnswer, PathGate };
export {
  CONFIG_PATH,
  HOOKS_PATH,
  JOB_SCOPE,
  MODS_SCOPE,
  WORKFLOW_PATHS,
  engineScopes,
  pathsAllowed,
  heldScope,
  pathGate,
};
