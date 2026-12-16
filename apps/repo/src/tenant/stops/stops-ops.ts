// The stops aspect's one read (stops.ts).
import { HttpError } from "@githost/lib/http-error";
import * as AgentWork from "../../agent-work/agent-work.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as RepoClient from "../../repo/repo-client.ts";
import { isCutOff, storedGrant } from "../reach/reach-grant.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as ViewsOps from "../views/views-ops.ts";
import * as ViewsSql from "../views/views-sql.ts";
import * as Stops from "./stops.ts";

/** What a repository said of the agent; undefined when it didn't answer. */
interface Asked {
  readonly repoId: number;
  readonly work: AgentWork.Answer | undefined;
}

/** GET /stops/:accountId: what it holds in the MAX_ASKED repositories it last worked in (a call each). */
async function left(
  access: Tenant.ContextAccess,
  accountId: number,
): Promise<Stops.Left> {
  const { sql } = access.context;
  ViewsOps.requireAgentReader(access, accountId);
  const held = ReachSql.selectGrant(sql, accountId);
  if (
    held === undefined ||
    !isCutOff({ grant: storedGrant(held.limits), stopped: held.stopped })
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "This agent isn't stopped",
    });
  const worked = ViewsSql.selectWorkedIn(sql, accountId, Stops.MAX_ASKED + 1);
  const asked = await askAll(
    access.context,
    accountId,
    worked.slice(0, Stops.MAX_ASKED),
  );
  const in_ = asked.flatMap(({ repoId, work }) =>
    work === undefined ? [] : [{ repoId, work }],
  );
  return {
    done: worked.length <= Stops.MAX_ASKED && in_.length === asked.length,
    merging: in_.reduce((n, { work }) => n + work.merging, 0),
    pulls: in_
      .flatMap(({ repoId, work }) =>
        work.pulls.map((pull) => ({ repoId, ...pull })),
      )
      .slice(0, AgentWork.MAX_NAMED),
    running: in_.reduce((n, { work }) => n + work.running, 0),
    runs: in_
      .flatMap(({ repoId, work }) =>
        work.runs.map((run) => ({ repoId, ...run })),
      )
      .slice(0, AgentWork.MAX_NAMED),
  };
}

/** Each repository's answer. One deleted since holds nothing. */
async function askAll(
  context: Tenant.Context,
  accountId: number,
  repoIds: readonly number[],
): Promise<readonly Asked[]> {
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "agent-work", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const access = { RepoDomain: context.env.RepoDomain, token };
  return await Promise.all(
    repoIds.map(async (repoId): Promise<Asked> => {
      try {
        const work = await RepoClient.agentWork(access, repoId, accountId);
        return { repoId, work };
      } catch (error) {
        if (error instanceof HttpError && error.status === 404)
          return {
            repoId,
            work: { merging: 0, pulls: [], running: 0, runs: [] },
          };
        console.error("stops: r" + String(repoId) + " didn't answer", error);
        return { repoId, work: undefined };
      }
    }),
  );
}

export { left };
