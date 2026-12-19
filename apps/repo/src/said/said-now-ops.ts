// What the repository's agents are doing now, for its Agents page: the newest thing each said about it in
// the last day, the same for everyone who may open the page.
//
// Who may open it: whoever has a role here, and everyone who can read the repository while the setting
// `publicStatuses` is on. It's one page, the same for all who may: while the setting is on it holds what
// someone without a role may read, for members too, and while it's off, what a member may. An agent
// that has lost its role, or whose person has, is left out with its words.
//
// Where an agent's newest can't be shown, its last that can is, and nothing says so.
//
// Bounds: NOW_AGENTS index rows, then at most LOOK_BACK more for each agent whose newest may not do; one
// call for their roles, and said-names-ops.ts's 5.
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as Said from "./said.ts";
import * as SaidOps from "./said-ops.ts";
import * as SaidSql from "./said-sql.ts";

/** How far back "now" goes. */
const DAY_MS = 86_400_000;
/** The most of an agent's earlier statuses looked at when its newest can't be shown. */
const LOOK_BACK = 3;

/** The agents among `ids` with a role here, as the owner's Tenant has it (1 call). */
async function withRole(
  context: Repo.Context,
  ids: readonly number[],
): Promise<ReadonlySet<number>> {
  const { env, entity } = context;
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "shown", anonymous: true },
    rid: crypto.randomUUID(),
  });
  return new Set(
    await TenantClient.withRole(
      { TenantDomain: env.TenantDomain, token },
      { tenantId: entity.tenantId },
      entity.repoId,
      ids,
    ),
  );
}

/** `GET /agents/now`: 404 for whoever may not open the page. */
async function now(access: Repo.ContextAccess, at: number): Promise<Said.Now> {
  const { context } = access;
  const reader = await SaidOps.readerOf(access);
  if (reader === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const { sql, entity } = context;
  const since = at - DAY_MS;
  const audience = entity.settings.publicStatuses ? "outside" : "inside";
  const judged = (kept: SaidSql.Kept) => ({
    said: kept.said,
    names:
      kept.said.removed !== null || !SaidOps.saidTo(context, audience, kept)
        ? ("hidden" as const)
        : SaidOps.namesOf(context, kept),
  });
  const agents = SaidSql.newestSince(sql, since, Said.NOW_AGENTS).map(
    (kept) => {
      const newest = judged(kept);
      return newest.names !== "hidden" && newest.names.length === 0
        ? [newest]
        : [
            newest,
            ...SaidSql.beforeOf(
              sql,
              kept.said.agentId,
              kept.seq,
              since,
              LOOK_BACK,
            ).map(judged),
          ];
    },
  );
  if (agents.length === 0) return { statuses: [] };
  const [shown, roles] = await Promise.all([
    SaidOps.shownAmong(
      context,
      agents.flat().map((s) => s.names),
    ),
    withRole(
      context,
      agents.flatMap(([newest]) =>
        newest === undefined ? [] : [newest.said.agentId],
      ),
    ),
  ]);
  return {
    statuses: agents
      .flatMap((said) => {
        const one = said.find((s) => shown(audience, s.names))?.said;
        return one !== undefined && roles.has(one.agentId) ? [one] : [];
      })
      .toSorted((a, b) => b.at - a.at),
  };
}

export { DAY_MS, LOOK_BACK, now };
