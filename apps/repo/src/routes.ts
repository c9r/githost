// Every route the repo Worker serves, by Domain: each Domain's table lives in its own
// `<domain>-routes.ts`, owned by its owner, and this file only gathers them. The most subrequests
// any one invocation makes is what worker-config.md's `limits.subrequests` is set from, and the
// contract test holds it under the production limit.

import type { Consumer, Route } from "@githost/lib/route-table";
import { CI_ROUTES } from "./ci/ci-routes.ts";
import { CODE_OBJECT_ROUTES, CODE_SERVICE_ROUTES } from "./code/code-table.ts";
import { COMMITS_ROUTES } from "./commits/commits-routes.ts";
import { GIT_OBJECT_ROUTES, GIT_SERVICE_ROUTES } from "./git/git-table.ts";
import { ISSUES_ROUTES } from "./issues/issues-routes.ts";
import { DECISIONS_ROUTES } from "./decisions/decisions-routes.ts";
import { RECORD_ROUTES } from "./record/record-routes.ts";
import { MERGE_ROUTES } from "./merge/merge-routes.ts";
import { PACKS_CONSUMERS, PACKS_OBJECT_ROUTES } from "./packs/jobs-table.ts";
import { MERGE_QUEUE_ROUTES } from "./merge-queue/merge-queue-routes.ts";
import { PROTECTION_ROUTES } from "./protection/protection-routes.ts";
import { PULLS_ROUTES } from "./pulls/pulls-routes.ts";
import { READS_ROUTES } from "./reads/reads-routes.ts";
import { REPO_ROUTES, REPO_SERVICE_ROUTES } from "./repo/repo-routes.ts";
import { INBOX_ROUTES } from "./inbox/inbox-routes.ts";
import { RUNNER_QUEUE_ROUTES } from "./runner-queue/runner-queue-routes.ts";
import { TENANT_ROUTES } from "./tenant/tenant-routes.ts";
import { WATCHES_ROUTES } from "./watches/watches-routes.ts";
import { OVERLAP_ROUTES } from "./overlap/overlap-routes.ts";

/** Each Domain's object routes, by the class that serves them. */
const OBJECT_ROUTES: Readonly<Record<string, readonly Route[]>> = {
  RepoDomain: [
    ...REPO_ROUTES,
    ...ISSUES_ROUTES,
    ...PULLS_ROUTES,
    ...GIT_OBJECT_ROUTES,
    ...CODE_OBJECT_ROUTES,
    ...MERGE_ROUTES,
    ...MERGE_QUEUE_ROUTES,
    ...DECISIONS_ROUTES,
    ...RECORD_ROUTES,
    ...CI_ROUTES,
    ...PACKS_OBJECT_ROUTES,
    ...PROTECTION_ROUTES,
    ...COMMITS_ROUTES,
    ...WATCHES_ROUTES,
    ...OVERLAP_ROUTES,
  ],
  TenantDomain: TENANT_ROUTES,
  InboxDomain: INBOX_ROUTES,
  RunnerQueueDomain: RUNNER_QUEUE_ROUTES,
};

/** The Worker's service-scope routes (no Domain entered). */
const SERVICE_ROUTES: readonly Route[] = [
  ...READS_ROUTES,
  ...REPO_SERVICE_ROUTES,
  ...GIT_SERVICE_ROUTES,
  ...CODE_SERVICE_ROUTES,
];

/** The queues the Worker consumes. */
const CONSUMERS: readonly Consumer[] = [...PACKS_CONSUMERS];

/** The production subrequest limit every invocation stays comfortably within (charter). */
const SUBREQUEST_CEILING = 16;

function maxSubrequests(): number {
  return Math.max(
    0,
    ...Object.values(OBJECT_ROUTES).flatMap((t) => t.map((r) => r.subrequests)),
    ...SERVICE_ROUTES.map((r) => r.subrequests),
    ...CONSUMERS.map((c) => c.maxBatchSize * c.subrequestsPerMessage),
  );
}

export {
  CONSUMERS,
  OBJECT_ROUTES,
  SERVICE_ROUTES,
  SUBREQUEST_CEILING,
  maxSubrequests,
};
