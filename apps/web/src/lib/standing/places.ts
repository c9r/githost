// Where an answer to a guess can be kept when its status names no issue: a repository, so that
// everyone who can read that repository can read it. The person chooses which.
import * as ReadsClient from "@githost/repo/reads";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";

/** A repository an answer can be kept in. */
export interface Place {
  readonly id: number;
  /** `owner/name`. */
  readonly name: string;
  /** Anyone at all can read it. */
  readonly open: boolean;
}

type Entry = ReadsClient.ReadableAnswer["found"][number]["repo"];

/** Repositories offered, at most: the agent's home lists them by id. */
const PLACES = 50;

const WRITES: ReadonlySet<string> = new Set(["write", "maintain", "admin"]);

/** Of the repositories the agent is in, those the viewer can write to: the latest to change first. */
export const placesOf = (repos: readonly Entry[]): Place[] =>
  repos
    .filter((r) => r.role !== null && WRITES.has(r.role))
    .toSorted((a, b) => b.updatedAt - a.updatedAt)
    .map((r) => ({
      id: r.repoId,
      name: r.ownerLogin + "/" + r.name,
      open: r.visibility === "public",
    }));

/**
 * The repositories the agent is in (its home, 1), as the viewer reads them now (1, none for none), and
 * whether the home had more.
 */
export async function readPlaces(
  s: Services,
  homeId: number,
  agentId: number,
): Promise<{ readonly places: readonly Place[]; readonly more: boolean }> {
  const { TenantDomain } = await s.env();
  const page = await s.withSeal((on) => {
    s.budget.spend("tenant person repos");
    return Tenant.agentRepos(
      { TenantDomain, token: on ?? undefined },
      { tenantId: homeId },
      { accountId: agentId, after: null, limit: PLACES },
    );
  });
  const ids = page.repos.map((r) => r.repoId);
  if (ids.length === 0) return { places: [], more: false };
  const { found } = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, { names: [], ids });
  });
  return {
    places: placesOf(found.map((f) => f.repo)),
    more: page.next !== null,
  };
}
