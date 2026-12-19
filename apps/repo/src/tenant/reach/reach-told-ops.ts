// A collaborator's change, told to its repository, whose webhooks and hooks hear it (repo/members.ts).
// Queued in the change's transaction (`reach/told`) and sent from the drain: one call. Only what
// GitHub's `member` is about: a direct grant on one repository. A team's grant, an organization's base
// role and the grants a repository is made with tell nothing.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Members from "../../repo/members.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as RepoClient from "../../repo/repo-client.ts";
import type * as Repo from "../../repo/repo.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";

/** `reach/told`: a direct grant on `repoId` changed. */
interface ToldMessage {
  readonly type: "reach/told";
  readonly repoId: number;
  readonly change: Members.Change;
}

/** Who is asking, as an event's actor; null for githost's own call. */
function actorOf(access: Tenant.ContextAccess): Repo.Actor | null {
  if (access.opened?.claims.kind === "service") return null;
  const p = TenantAuth.principalOf(access);
  return { accountId: p.id, ownerId: p.owner };
}

/** Queue the telling, in the change's transaction. A change of limits alone leaves the role: nothing. */
function queue(
  access: Tenant.ContextAccess,
  repoId: number,
  change: Pick<Members.Change, "accountId" | "from" | "to">,
  now: number,
): void {
  if (change.from === change.to) return;
  const message: ToldMessage = {
    type: "reach/told",
    repoId,
    change: { ...change, by: actorOf(access), at: now },
  };
  QueueSql.enqueue(access.context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/** One call. A repository that's gone hears nothing; any other failure throws, and is tried again. */
async function tell(
  context: Tenant.Context,
  message: ToldMessage,
): Promise<void> {
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "roles", anonymous: true },
    rid: crypto.randomUUID(),
  });
  try {
    await RepoClient.roleChanged(
      { RepoDomain: context.env.RepoDomain, token },
      message.repoId,
      message.change,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return;
    throw error;
  }
}

export type { ToldMessage };
export { queue, tell };
