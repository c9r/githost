// The deployments pages' reads on repo's deployments client: the environments, each with its newest
// deployment, and one environment's deployments newest first (GitHub's activity log), each with its
// creator named.
//
// Bounds, in subrequests, after the repository (2):
// - readEnvironments: the environments with their newest deployments (1), then the people (1): 2.
// - readActivity: the page (1), then the people (1): 2.

import * as DeploymentsClient from "@githost/repo/deployments-client";
import type * as Deployments from "@githost/repo/deployments";
import type { Kind } from "../api";
import type { Services } from "../services/request";
import { onRepo, people, type People } from "./collab";
import type { FoundRepo } from "./page";

/** Environments the page lists: GitHub's own most, a repository's whole list in practice. */
export const ENVIRONMENTS_LISTED = 100;
/** Deployments an activity page lists. */
export const DEPLOYMENTS_LISTED = 20;

/** A deployment's state as the pages label it: its newest status's, `destroyed` for a transient one made inactive, `none` before any. */
export type ShownState = Deployments.State | "destroyed" | "none";

/** A deployment as the pages draw it. */
export interface DeploymentRow {
  readonly id: number;
  readonly sha: string;
  readonly ref: string;
  readonly task: string;
  readonly environment: string;
  readonly description: string;
  readonly state: ShownState;
  /** Its newest status's words; "" when it said none. */
  readonly statusDescription: string;
  /** Where it's served, and where its log is; "" when not said. */
  readonly environmentUrl: string;
  readonly logUrl: string;
  readonly creator: { readonly login: string; readonly kind: Kind };
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** An environment with its newest deployment (null before any). */
export interface EnvironmentRow {
  readonly name: string;
  readonly newest: DeploymentRow | null;
}

const shownState = (d: Deployments.Val): ShownState =>
  d.state === undefined
    ? "none"
    : d.state === "inactive" && d.transient
      ? "destroyed"
      : d.state;

/** Only web addresses link: a status's URL is whatever its writer sent. */
export const webLink = (url: string): string | undefined =>
  /^https?:\/\//i.test(url) ? url : undefined;

function rowOf(d: Deployments.Val, who: People): DeploymentRow {
  const creator = who(d.creator.accountId);
  return {
    id: d.deploymentId,
    sha: d.sha,
    ref: d.ref,
    task: d.task,
    environment: d.environment,
    description: d.description,
    state: shownState(d),
    statusDescription: d.statusDescription,
    environmentUrl: d.environmentUrl,
    logUrl: d.logUrl,
    creator: {
      login: creator.login,
      kind: creator.type === "Bot" ? "agent" : "user",
    },
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

/** The repository's environments by name, each with its newest deployment, and how many there are. */
export async function readEnvironments(
  s: Services,
  found: FoundRepo,
): Promise<{
  readonly items: readonly EnvironmentRow[];
  readonly total: number;
}> {
  const list = await onRepo(s, "repo environments", (a) =>
    DeploymentsClient.listEnvironments(a, found.repoId, {
      limit: ENVIRONMENTS_LISTED,
    }),
  );
  const newest = list.items.map((_e, i) => list.newest[i] ?? null);
  const who = await people(
    s,
    newest.flatMap((d) => (d === null ? [] : [d.creator.accountId])),
  );
  return {
    items: list.items.map((e, i) => {
      const d = newest[i] ?? null;
      return { name: e.name, newest: d === null ? null : rowOf(d, who) };
    }),
    total: list.total,
  };
}

/**
 * Deployments newest first, to `environment` when given, below deployment id `before` (a previous
 * page's `next`).
 */
export async function readActivity(
  s: Services,
  found: FoundRepo,
  environment: string | undefined,
  before: string | null,
): Promise<{
  readonly items: readonly DeploymentRow[];
  readonly next: string | null;
}> {
  const b = Number(before);
  const page = await onRepo(s, "repo deployments", (a) =>
    DeploymentsClient.listDeployments(a, found.repoId, {
      environment,
      before: Number.isSafeInteger(b) && b > 0 ? b : undefined,
      limit: DEPLOYMENTS_LISTED,
    }),
  );
  const who = await people(
    s,
    page.items.map((d) => d.creator.accountId),
  );
  return { items: page.items.map((d) => rowOf(d, who)), next: page.next };
}
