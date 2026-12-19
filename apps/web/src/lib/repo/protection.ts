// One branch rule in the settings (pages/[owner]/[repo]/settings/branches/[...pattern].astro), on
// the repository's Repo object with the viewer's seal: its protected patterns and their rules
// (ProtectionClient), written back whole with only the required checks, the approvals or the merge queue changed. The workflow job
// names come from the checks at the default branch's tip (RefsClient, then CiClient): a check a job
// makes defaults to "githost runs it", so a new rule is safe without anyone knowing the field exists.
//
// Bounds, in subrequests: ruleView 3 (the rules, the default branch's tip, its checks); saveRule,
// saveLands and saveQueue 1 each.

import * as CiClient from "@githost/repo/ci-client";
import { HttpError } from "@githost/lib/http-error";
import type * as Protection from "@githost/repo/protection";
import { mostSpecific } from "@githost/repo/patterns";
import * as ProtectionClient from "@githost/repo/protection-client";
import * as RefsClient from "@githost/repo/refs-client";
import {
  QUEUE_DEFAULTS,
  type Lands,
  type QueueForm,
  type RequiredRow,
} from "../protection";
import type { Services } from "../services/request";
import type { FoundRepo } from "./page";

/** Checks read at the default branch's tip for the job names: one page. */
const CHECKS_READ = 100;

/** What a new rule starts as: the rule a protected branch has always had (a pull request, one approval of its head). */
const NEW_RULE: Protection.Rule = {
  reviews: {
    count: 1,
    dismissStale: true,
    lastPush: false,
    codeOwners: false,
  },
  checks: null,
  enforceAdmins: true,
  linearHistory: false,
  forcePushes: false,
  deletions: false,
  blockCreations: false,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
};

/** What the page reads for `pattern` (a branch name or pattern, refs/heads/ left off). */
export interface RuleView {
  /** The rule that applies: this pattern's own, or a broader pattern's; null when none does. */
  readonly found: Protection.Val | null;
  /** Whether `found` is this pattern's own rule. */
  readonly own: boolean;
  /** The checks the default branch's workflow jobs made, by name, sorted. */
  readonly jobs: string[];
}

type Access = Parameters<typeof ProtectionClient.listRules>[0];

async function access(s: Services, on: string | null): Promise<Access> {
  return { RepoDomain: (await s.env()).RepoDomain, token: on ?? undefined };
}

/** The pattern as Repo normalizes a branch's: `refs/heads/<pattern>`. */
const full = (pattern: string): string => "refs/heads/" + pattern;

/** The rule for `pattern` and the default branch's job names. */
export async function ruleView(
  s: Services,
  r: FoundRepo,
  pattern: string,
): Promise<RuleView> {
  const branch = r.view.empty ? null : r.view.repo.defaultBranch;
  return s.withSeal(async (on) => {
    const a = await access(s, on);
    s.budget.spend("repo protection rules");
    const [rules, jobs] = await Promise.all([
      ProtectionClient.listRules(a, r.repoId),
      branch === null ? Promise.resolve([]) : jobNames(s, a, r.repoId, branch),
    ]);
    // Its own rule, else the one that applies as merge and push choose it: the most specific
    // pattern that matches, ties to the first in protection's stored order.
    const own = rules.find((x) => x.pattern === full(pattern));
    const found = own ?? mostSpecific(full(pattern), rules);
    return { found, own: own !== undefined, jobs };
  });
}

/** Every rule here, as any reader sees them. 1 subrequest. */
export async function rulesOf(
  s: Services,
  repoId: number,
): Promise<readonly Protection.Val[]> {
  return s.withSeal(async (on) => {
    const a = await access(s, on);
    s.budget.spend("repo protection rules");
    return (await ProtectionClient.readRules(a, repoId, false)).rules;
  });
}

/** The names of the checks workflow jobs made at `branch`'s tip; none when it can't tell. */
async function jobNames(
  s: Services,
  a: Access,
  repoId: number,
  branch: string,
): Promise<string[]> {
  try {
    s.budget.spend("repo branch tip");
    const tip = await RefsClient.branchTip(a, repoId, branch);
    if (tip === undefined) return [];
    s.budget.spend("repo checks");
    const page = await CiClient.listChecks(a, repoId, tip, {
      limit: CHECKS_READ,
    });
    return [
      ...new Set(page.items.filter((c) => c.kind === "job").map((c) => c.name)),
    ].sort();
  } catch (e) {
    // No such branch or checks for the viewer (a 4xx): no job names. Anything else is the error
    // it is, so a check never quietly defaults to "anyone with write can report it".
    if (e instanceof HttpError && e.status < 500) return [];
    throw e;
  }
}

/** The rule's required checks, each with its source. */
export function requiredRows(found: Protection.Val | null): RequiredRow[] {
  const c = found?.rule.checks;
  if (c === null || c === undefined) return [];
  return c.contexts.map((context) => ({
    context,
    source: c.runner.includes(context) ? "runner" : "any",
  }));
}

/** How a change lands under the rule; a new rule's when there's none. */
export function landsBy(found: Protection.Val | null): Lands {
  const reviews = (found?.rule ?? NEW_RULE).reviews;
  return reviews === null ? "push" : reviews.count;
}

/** The rule's review settings with `lands`: its others kept. */
function reviewsWith(
  rule: Protection.Rule,
  lands: Lands,
): Protection.Rule["reviews"] {
  if (lands === "push") return null;
  const now = rule.reviews ?? NEW_RULE.reviews;
  if (now === null) return null;
  return { ...now, count: lands };
}

/** Writes how a change lands under `pattern`'s rule, and whether it refuses new branches; its required checks as they are. */
export async function saveLands(
  s: Services,
  r: FoundRepo,
  pattern: string,
  found: Protection.Val | null,
  lands: Lands,
  blockCreations: boolean,
): Promise<void> {
  const rule = found?.rule ?? NEW_RULE;
  await putRule(s, r, pattern, {
    ...rule,
    reviews: reviewsWith(rule, lands),
    blockCreations,
    bypassTeams: rule.bypassTeams.map((t) => t.slug),
  });
}

/** Writes `pattern`'s rule: `found`'s (or a new one), with `rows` as its required checks. */
export async function saveRule(
  s: Services,
  r: FoundRepo,
  pattern: string,
  found: Protection.Val | null,
  rows: RequiredRow[],
  strict: boolean,
): Promise<void> {
  const rule = found?.rule ?? NEW_RULE;
  await putRule(s, r, pattern, {
    ...rule,
    checks:
      rows.length > 0
        ? {
            strict,
            contexts: rows.map((x) => x.context),
            runner: rows
              .filter((x) => x.source === "runner")
              .map((x) => x.context),
          }
        : null,
    bypassTeams: rule.bypassTeams.map((t) => t.slug),
  });
}

/** The rule's merge queue as the form shows it; GitHub's defaults when it has none. */
export function queueView(found: Protection.Val | null): {
  on: boolean;
  form: QueueForm;
} {
  const q = found?.rule.mergeQueue ?? null;
  if (q === null) return { on: false, form: QUEUE_DEFAULTS };
  const { method, timeout, maxBuild, maxMerge, minMerge, minWait } = q;
  return {
    on: true,
    form: { method, timeout, maxBuild, maxMerge, minMerge, minWait },
  };
}

/** Writes `pattern`'s rule: `found`'s (or a new one), its merge queue `queue`, or none. */
export async function saveQueue(
  s: Services,
  r: FoundRepo,
  pattern: string,
  found: Protection.Val | null,
  queue: QueueForm | null,
): Promise<void> {
  const rule = found?.rule ?? NEW_RULE;
  await putRule(s, r, pattern, {
    ...rule,
    mergeQueue: queue === null ? null : { ...queue, grouping: "ALLGREEN" },
    bypassTeams: rule.bypassTeams.map((t) => t.slug),
  });
}

async function putRule(
  s: Services,
  r: FoundRepo,
  pattern: string,
  write: Protection.RuleWrite,
): Promise<void> {
  await s.withSeal(async (on) => {
    s.budget.spend("repo protection put");
    return ProtectionClient.putRule(
      await access(s, on),
      r.repoId,
      full(pattern),
      write,
    );
  });
}
