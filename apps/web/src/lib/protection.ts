// Branch protection in the settings (pages/[owner]/[repo]/settings/branches/[...pattern].astro):
// GitHub's routes only. One rule is read with GET …/branches/{pattern}/protection, and written
// back whole with PUT, changing only its required checks. The repository's workflow job names come
// from the default branch's latest check runs (one call): a check a job makes defaults to "githost
// runs it" (app_id 15368), so a new rule is safe without anyone knowing the field exists.
import { fullName } from "./access";
import { ApiError, type Api } from "./api";
import { RUNNER_APP_ID } from "./collab";
import { repoSettingsPath } from "./format";

export type Source = "runner" | "any";
export interface RequiredRow {
  context: string;
  source: Source;
}

/** GitHub's protection object, as much of it as a PUT must carry back. */
export interface Protection {
  pattern?: string;
  migrated?: boolean;
  required_status_checks?: {
    strict: boolean;
    contexts: string[];
    checks?: { context: string; app_id: number | null }[];
  };
  required_pull_request_reviews?: {
    required_approving_review_count: number;
    dismiss_stale_reviews: boolean;
    require_code_owner_reviews: boolean;
    require_last_push_approval: boolean;
    require_merger_approval?: boolean;
    bypass_pull_request_allowances?: { users: { login: string }[] };
  };
  enforce_admins: { enabled: boolean };
  required_linear_history: { enabled: boolean };
  allow_force_pushes: { enabled: boolean };
  allow_deletions: { enabled: boolean };
  lock_branch: { enabled: boolean };
  required_conversation_resolution: { enabled: boolean };
  merge_queue?: Record<string, unknown> | null;
}

/** What a new rule starts as: the rule a protected branch has always had (a pull request, one approval of its head). */
export const NEW_RULE: Protection = {
  required_pull_request_reviews: {
    required_approving_review_count: 1,
    dismiss_stale_reviews: true,
    require_code_owner_reviews: false,
    require_last_push_approval: false,
    require_merger_approval: true,
  },
  enforce_admins: { enabled: true },
  required_linear_history: { enabled: false },
  allow_force_pushes: { enabled: false },
  allow_deletions: { enabled: false },
  lock_branch: { enabled: false },
  required_conversation_resolution: { enabled: false },
  merge_queue: null,
};

const v3repo = (name: string) =>
  `/repos/${fullName(name).split("/").map(encodeURIComponent).join("/")}`;
const at = (name: string, pattern: string) =>
  `${v3repo(name)}/branches/${encodeURIComponent(pattern)}/protection`;

/** The rule written for `pattern` (or the one that applies to it), or null if nothing protects it. */
export async function readRule(
  api: Api,
  name: string,
  pattern: string,
): Promise<Protection | null> {
  try {
    return await api.v3<Protection>(at(name, pattern));
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/** The rule's required checks, each with its source. */
export function requiredRows(p: Protection | null): RequiredRow[] {
  const sc = p?.required_status_checks;
  if (sc === undefined) return [];
  const checks =
    sc.checks ?? sc.contexts.map((context) => ({ context, app_id: null }));
  return checks.map((c) => ({
    context: c.context,
    source: c.app_id === RUNNER_APP_ID ? "runner" : "any",
  }));
}

/** Names of the checks the repository's workflow jobs made at the default branch's tip (one call; none if it fails). */
export async function jobNames(
  api: Api,
  name: string,
  defaultBranch: string | null,
): Promise<string[]> {
  if (defaultBranch === null || defaultBranch === "") return [];
  const r = await api
    .v3<{ check_runs: { name: string; workflow_run_id?: number | null }[] }>(
      `${v3repo(name)}/commits/${encodeURIComponent(defaultBranch)}/check-runs?filter=latest&per_page=100`,
    )
    .catch(() => null);
  return [
    ...new Set(
      (r?.check_runs ?? [])
        .filter(
          (c) =>
            c.workflow_run_id !== undefined &&
            c.workflow_run_id !== null &&
            c.workflow_run_id !== 0,
        )
        .map((c) => c.name),
    ),
  ].sort();
}

/** A check a workflow job makes starts as "githost runs it"; anything else as "anyone with write". */
export const defaultSource = (context: string, jobs: string[]): Source =>
  jobs.includes(context) ? "runner" : "any";

/** PUT the rule back as read, with `rows` as its required checks (none: no required checks). */
export async function writeRule(
  api: Api,
  name: string,
  pattern: string,
  p: Protection,
  rows: RequiredRow[],
  strict: boolean,
): Promise<void> {
  const rv = p.required_pull_request_reviews;
  await api.v3send("PUT", at(name, pattern), {
    required_status_checks:
      rows.length > 0
        ? {
            strict,
            checks: rows.map((r) => ({
              context: r.context,
              app_id: r.source === "runner" ? RUNNER_APP_ID : null,
            })),
          }
        : null,
    required_pull_request_reviews:
      rv !== undefined
        ? {
            required_approving_review_count: rv.required_approving_review_count,
            dismiss_stale_reviews: rv.dismiss_stale_reviews,
            require_code_owner_reviews: rv.require_code_owner_reviews,
            require_last_push_approval: rv.require_last_push_approval,
            require_merger_approval: rv.require_merger_approval === true,
            bypass_pull_request_allowances: {
              users: (rv.bypass_pull_request_allowances?.users ?? []).map(
                (u) => u.login,
              ),
            },
          }
        : null,
    enforce_admins: p.enforce_admins.enabled,
    restrictions: null,
    required_linear_history: p.required_linear_history.enabled,
    allow_force_pushes: p.allow_force_pushes.enabled,
    allow_deletions: p.allow_deletions.enabled,
    lock_branch: p.lock_branch.enabled,
    required_conversation_resolution:
      p.required_conversation_resolution.enabled,
    merge_queue: p.merge_queue ?? null,
  });
}

/** The edit page of one pattern's rule. */
export const rulePath = (name: string, pattern: string) =>
  `${repoSettingsPath(name, "branches")}/${pattern.split("/").map(encodeURIComponent).join("/")}`;

export const SOURCES: { key: Source; label: string }[] = [
  { key: "runner", label: "githost runs it" },
  { key: "any", label: "anyone with write can report it" },
];
