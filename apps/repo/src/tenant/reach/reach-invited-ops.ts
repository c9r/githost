// An invitation, told in the Inbox of whoever answers it: the invitee, or an invited agent's person
// (its home, as views-ops homeOf reads it), with GitHub's `invitation` reason and a
// RepositoryInvitation subject, or an OrganizationInvitation one with no repository (only a person is
// invited to an organization). Queued in the invitation's transaction (`reach/invited`) and sent from
// the drain: one call. The Inbox keeps one per event, so a send tried again, or an invitation
// renewed under the same id, is one notification.
import { isAgentId } from "@githost/directory/read";
import { invitationId } from "@githost/github-shapes/invitations";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "../../inbox/inbox-client.ts";
import type * as Inbox from "../../inbox/inbox.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Tenant from "../tenant.ts";
import type * as Reach from "./reach.ts";
import * as ReachSql from "./reach-sql.ts";

/** `reach/invited`: the invitation `inviteId` was made here at `at`. */
interface InvitedMessage {
  readonly type: "reach/invited";
  readonly inviteId: number;
  readonly at: number;
}

/** Queue the Inbox notice for an invitation just written, in its transaction. */
function queue(context: Tenant.Context, i: Reach.Invitation): void {
  const message: InvitedMessage = {
    type: "reach/invited",
    inviteId: i.inviteId,
    at: i.createdAt,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: i.createdAt,
  });
}

/** Whose Inbox hears of an invitation to `inviteeId`: a person themself, an agent its home; null for none known. */
function hearerOf(context: Tenant.Context, inviteeId: number): number | null {
  if (!isAgentId(inviteeId)) return inviteeId;
  const a = DirectorySql.selectAccount(context.sql, inviteeId);
  if (a?.kind === "Bot" && a.ownerId !== null) return a.ownerId;
  return ReachSql.selectAgentHome(context.sql, inviteeId);
}

/** Whose Inbox hears the invitation, and what: null once it, its repository or a hearer is gone. */
function deliveryOf(
  context: Tenant.Context,
  message: InvitedMessage,
): { readonly to: number; readonly delivery: Inbox.Delivery } | null {
  const { sql } = context;
  const row = ReachSql.selectInvitation(sql, message.inviteId);
  // Answered or withdrawn before it was told: nothing is waiting for anyone.
  if (row === undefined) return null;
  const to = hearerOf(context, row.inviteeId);
  if (to === null) return null;
  const tenantId = context.entity.tenantId;
  const owner = DirectorySql.selectAccount(sql, tenantId)?.login ?? null;
  const wireId = invitationId(tenantId, row.inviteId);
  const common: Omit<Inbox.Delivery, "repo" | "subject"> = {
    event: "invitation-" + String(wireId),
    reason: "invitation",
    involved: null,
    actor: {
      accountId: row.invitedBy,
      kind: isAgentId(row.invitedBy) ? "Bot" : "User",
      ownerId: null,
    },
    retiredMentionId: null,
    watch: null,
    state: null,
    look: false,
    admin: false,
    at: message.at,
  };
  if (row.kind === "org") {
    if (owner === null) return null;
    return {
      to,
      delivery: {
        ...common,
        repo: null,
        subject: {
          type: "OrganizationInvitation",
          title: "Invitation to join " + owner,
          url:
            context.env.PUBLIC_ORIGIN +
            "/api/v3/user/memberships/orgs/" +
            encodeURIComponent(owner),
        },
      },
    };
  }
  if (row.repoId === null) return null;
  const repo = DirectorySql.selectRepo(sql, row.repoId);
  if (repo === undefined) return null;
  const where = owner === null ? repo.name : owner + "/" + repo.name;
  // An agent's is told to its person, so it names the agent: by login when this Tenant knows it.
  const invitee =
    to === row.inviteeId
      ? null
      : (DirectorySql.selectAccount(sql, row.inviteeId)?.login ?? "your agent");
  return {
    to,
    delivery: {
      ...common,
      repo: { repoId: repo.repoId, tenantId, visibility: repo.visibility },
      subject: {
        type: "RepositoryInvitation",
        title:
          invitee === null
            ? "Invitation to join " + where
            : "Invitation for " + invitee + " to join " + where,
        url:
          context.env.PUBLIC_ORIGIN +
          "/api/v3/user/repository_invitations/" +
          String(wireId),
      },
    },
  };
}

/**
 * `reach/invited`: the notice sent, one call. An Inbox that isn't there (404, 410: an organization's
 * agent's home, or an account gone) is let go; any other failure throws, and the drain tries again.
 */
async function tell(
  context: Tenant.Context,
  message: InvitedMessage,
): Promise<void> {
  const made = deliveryOf(context, message);
  if (made === null) return;
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "deliver", anonymous: true },
    rid: crypto.randomUUID(),
  });
  try {
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: made.to },
      made.delivery,
    );
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 410)
    ) {
      console.error(
        "reach: no Inbox for a" +
          String(made.to) +
          " to hear invitation " +
          String(message.inviteId),
      );
      return;
    }
    throw error;
  }
}

export type { InvitedMessage };
export { deliveryOf, queue, tell };
