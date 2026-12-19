// Every route the repo Worker serves, by Domain: each Domain's table lives in its own
// `<domain>-routes.ts`, owned by its owner, and this file only gathers them. The most subrequests
// any one invocation makes, a route's, a consumer's batch or a Domain's alarm (ALARM_BUDGETS), is
// what worker-config.md's `limits.subrequests` is set from, and the contract test holds it under
// the production limit.

import type { Consumer, ObjectRows, Route } from "@githost/lib/route-table";
import { CI_ROUTES, CI_SERVICE_ROUTES } from "./ci/ci-routes.ts";
import { CODE_OBJECT_ROUTES, CODE_SERVICE_ROUTES } from "./code/code-table.ts";
import {
  COMMITS_ROUTES,
  COMMITS_SERVICE_ROUTES,
} from "./commits/commits-routes.ts";
import { OBJECTS_ROUTES } from "./objects/objects-routes.ts";
import { GIT_OBJECT_ROUTES, GIT_SERVICE_ROUTES } from "./git/git-table.ts";
import {
  IMPORTS_OBJECT_ROUTES,
  IMPORTS_SERVICE_ROUTES,
} from "./imports/imports-table.ts";
import { ISSUES_ROUTES } from "./issues/issues-routes.ts";
import { PROJECT_ITEMS_ROUTES } from "./project-items/project-items-routes.ts";
import { SPEND_ROUTES } from "./spend/spend-routes.ts";
import { DECISIONS_ROUTES } from "./decisions/decisions-routes.ts";
import { SAID_ROUTES } from "./said/said-routes.ts";
import { PROVENANCE_ROUTES } from "./provenance/provenance-routes.ts";
import { PUSH_HOOKS_ROUTES } from "./pushhooks/pushhooks-routes.ts";
import { RECORD_ROUTES } from "./record/record-routes.ts";
import { FORKS_ROUTES, FORKS_SERVICE_ROUTES } from "./forks/forks-routes.ts";
import { WIKI_ROUTES } from "./wiki/wiki-routes.ts";
import { MERGE_ROUTES } from "./merge/merge-routes.ts";
import {
  CODESPACES_ROUTES,
  REPO_CODESPACES_ROUTES,
} from "./codespaces/codespaces-routes.ts";
import { CODESPACES_CLAUDE_ROUTES } from "./codespaces/codespaces-claude-routes.ts";
import { KEYS_ROUTES, REPO_KEYS_ROUTES } from "./keys/keys-routes.ts";
import { MIRROR_ROUTES } from "./mirror/mirror-routes.ts";
import { NETWORK_ROUTES } from "./network/network-routes.ts";
import {
  PROJECTS_ROUTES,
  PROJECTS_SERVICE_ROUTES,
} from "./projects/projects-routes.ts";
import { DEAD_CONSUMERS } from "./dead/dead-table.ts";
import { PACKS_CONSUMERS, PACKS_OBJECT_ROUTES } from "./packs/jobs-table.ts";
import { MERGE_QUEUE_ROUTES } from "./merge-queue/merge-queue-routes.ts";
import { PROTECTION_ROUTES } from "./protection/protection-routes.ts";
import { SECRET_SCANNING_ROUTES } from "./secret-scanning/secret-scanning-routes.ts";
import { PULLS_ROUTES } from "./pulls/pulls-routes.ts";
import {
  RELEASES_ROUTES,
  RELEASES_SERVICE_ROUTES,
} from "./releases/releases-routes.ts";
import { DEPLOYMENTS_ROUTES } from "./deployments/deployments-routes.ts";
import { READS_ROUTES } from "./reads/reads-routes.ts";
import { RANK_ROUTES } from "./rank/rank-routes.ts";
import { REPO_ROUTES, REPO_SERVICE_ROUTES } from "./repo/repo-routes.ts";
import { INBOX_ROUTES } from "./inbox/inbox-routes.ts";
import { RUNNER_QUEUE_ROUTES } from "./runner-queue/runner-queue-routes.ts";
import { TENANT_ROUTES } from "./tenant/tenant-routes.ts";
import { SUBSCRIPTIONS_ROUTES } from "./subscriptions/subscriptions-routes.ts";
import { WATCHES_ROUTES } from "./watches/watches-routes.ts";
import { OVERLAPS_ROUTES } from "./overlaps/overlaps-routes.ts";
import {
  WEBHOOKS_CONSUMERS,
  WEBHOOKS_ROUTES,
} from "./webhooks/webhooks-routes.ts";

/** Each Domain's object routes, by the class that serves them. */
const OBJECT_ROUTES: Readonly<Record<string, readonly Route[]>> = {
  RepoDomain: [
    ...REPO_ROUTES,
    ...ISSUES_ROUTES,
    ...PROJECT_ITEMS_ROUTES,
    ...SPEND_ROUTES,
    ...PULLS_ROUTES,
    ...GIT_OBJECT_ROUTES,
    ...IMPORTS_OBJECT_ROUTES,
    ...CODE_OBJECT_ROUTES,
    ...MERGE_ROUTES,
    ...MERGE_QUEUE_ROUTES,
    ...DECISIONS_ROUTES,
    ...SAID_ROUTES,
    ...RECORD_ROUTES,
    ...PROVENANCE_ROUTES,
    ...PUSH_HOOKS_ROUTES,
    ...CI_ROUTES,
    ...PACKS_OBJECT_ROUTES,
    ...PROTECTION_ROUTES,
    ...SECRET_SCANNING_ROUTES,
    ...COMMITS_ROUTES,
    ...OBJECTS_ROUTES,
    ...RELEASES_ROUTES,
    ...DEPLOYMENTS_ROUTES,
    ...WATCHES_ROUTES,
    ...SUBSCRIPTIONS_ROUTES,
    ...OVERLAPS_ROUTES,
    ...FORKS_ROUTES,
    ...WIKI_ROUTES,
    ...WEBHOOKS_ROUTES,
    ...REPO_KEYS_ROUTES,
    ...REPO_CODESPACES_ROUTES,
    ...MIRROR_ROUTES,
  ],
  TenantDomain: TENANT_ROUTES,
  InboxDomain: INBOX_ROUTES,
  RunnerQueueDomain: RUNNER_QUEUE_ROUTES,
  NetworkDomain: NETWORK_ROUTES,
  KeysDomain: [
    ...KEYS_ROUTES,
    ...CODESPACES_ROUTES,
    ...CODESPACES_CLAUDE_ROUTES,
  ],
  ProjectDomain: PROJECTS_ROUTES,
};

/** The Worker's service-scope routes (no Domain entered). */
const SERVICE_ROUTES: readonly Route[] = [
  ...READS_ROUTES,
  ...RANK_ROUTES,
  ...REPO_SERVICE_ROUTES,
  ...PROJECTS_SERVICE_ROUTES,
  ...RELEASES_SERVICE_ROUTES,
  ...COMMITS_SERVICE_ROUTES,
  ...GIT_SERVICE_ROUTES,
  ...IMPORTS_SERVICE_ROUTES,
  ...CODE_SERVICE_ROUTES,
  ...CI_SERVICE_ROUTES,
  ...FORKS_SERVICE_ROUTES,
];

/**
 * Each Domain's alarm: its own invocation of the repo Worker, so it counts against the same limit as
 * a route. Its drain charges each message its type's declared cost and stops before one that no
 * longer fits (@githost/lib/queue-ops drainBudget), so an alarm makes at most its budget whatever
 * its queue holds; the rest waits for the next alarm. Each budget covers its Domain's costliest
 * message type (test/alarms.test.ts), or that message would never run.
 */
const ALARM_BUDGETS = {
  /**
   * Its costliest message is the merge queue's landing, merge-queue/land (30): MergePath's prepare
   * for each of at most MAX_LAND_TOGETHER (5) entries landing together (merge-queue-ops.ts
   * LAND_SUBREQUESTS), none of it growing with the queue. Then a hook's comment on an issue file,
   * pushhooks/comment-file (25): whoever landed the hook (1) and a commit's calls
   * (pushhooks-effects.ts). Then record/close and merge/auto; the rest wait for the next alarm.
   */
  RepoDomain: 30,
  /** Its views' deliveries (1 each). */
  TenantDomain: 4,
  /** Its outbox's sends (1 each). */
  RunnerQueueDomain: 4,
  /** Settle 1, judge 1, and the push drain's 8 (src/inbox/inbox-domain.ts). */
  InboxDomain: 10,
  /**
   * A page of its audit log's copies to the owner's Tenant (projects-audit.ts) 1, auto-archive's
   * counts 1, and a restore given up (projects-restore.ts) 1.
   */
  ProjectDomain: 3,
} as const satisfies Readonly<Record<string, number>>;

/** The Beacon entrypoint's own invocation, on a miss: the directory's name lookup and RepoDomain's read. */
const BEACON_SUBREQUESTS = 2;

/** The queues the Worker consumes. */
const CONSUMERS: readonly Consumer[] = [
  ...PACKS_CONSUMERS,
  ...WEBHOOKS_CONSUMERS,
  ...DEAD_CONSUMERS,
];

/**
 * The hard cap on any one invocation's declared subrequests: 1% of Workers Paid's 10,000 (Cloudflare's
 * limits, 2026-02). What the gate catches is a count that grows: each route declares a fixed count,
 * with its bound stated beside it (git-table.ts: /git/receive's 31, held by git's 100 MB body to 20
 * parts), and a fixed count is fine at any size under this. It was 17, our own margin, never
 * Cloudflare's.
 */
const SUBREQUEST_CEILING = 100;

function maxSubrequests(): number {
  return Math.max(
    0,
    ...Object.values(OBJECT_ROUTES).flatMap((t) => t.map((r) => r.subrequests)),
    ...SERVICE_ROUTES.map((r) => r.subrequests),
    ...CONSUMERS.map((c) => c.maxBatchSize * c.subrequestsPerMessage),
    ...Object.values(ALARM_BUDGETS),
    BEACON_SUBREQUESTS,
  );
}

/**
 * Each Domain class's own rows (route-table's ObjectRows): what every request pays before its route's
 * own `rows`, an alarm's rows outside its messages, and any other entry point's. A request pays the
 * schema's version row and the queue's look at what's due, both once a wake, and one row written when
 * it moves the alarm (setAlarm). tests/system/rows.test.ts holds each use to them.
 */
const OBJECT_ROWS: Readonly<Record<string, ObjectRows>> = {
  RepoDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 60, written: 14 },
  },
  TenantDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 60, written: 7 },
  },
  InboxDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 50, written: 7 },
    // A long-poll's socket closing (webSocketClose).
    other: { read: 40, written: 10 },
  },
  ProjectDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 30, written: 6 },
  },
  // Keys and codespace secrets: no queue, so a request pays only the schema's row. Its alarm sends an
  // audit entry's copy; the round doesn't reach it, so that number is a first guess to correct.
  KeysDomain: {
    request: { read: 1, written: 0 },
    alarm: { read: 20, written: 5 },
  },
  RunnerQueueDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 40, written: 5 },
  },
};

export {
  ALARM_BUDGETS,
  BEACON_SUBREQUESTS,
  CONSUMERS,
  OBJECT_ROUTES,
  OBJECT_ROWS,
  SERVICE_ROUTES,
  SUBREQUEST_CEILING,
  maxSubrequests,
};
