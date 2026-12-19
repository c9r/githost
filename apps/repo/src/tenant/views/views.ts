// The views aspect's contract (org-views-design.md, fed views piece 2). Reach is pulled at read time
// from the Tenant that holds it; what a home keeps is `sources`: the Tenants its accounts read, with
// the `(sig, epoch)` the merge's page cache keys on. Each sending Tenant tells a home in order,
// through its outbox (`views/deliver`), when one of the home's accounts gains or loses reach there.

import type { Excerpt } from "../../events/excerpt.ts";
import type * as Feed from "../feed/feed.ts";
import type * as Ingest from "../ingest/ingest.ts";
import type * as Reach from "../reach/reach.ts";

/**
 * An item from a Tenant's outbox to a reader's home, applied in order. A home's sources are the
 * Tenants where its account holds reach, by membership or by a direct grant: each is pulled at read
 * time and ranked there, so nothing about a repository is pushed.
 */
type ViewItem =
  | {
      /**
       * The account now holds reach in the sending Tenant, or its standing there changed: its member
       * role, or null for a direct grant only. The home keeps the latest, in outbox order.
       */
      readonly kind: "source";
      readonly accountId: number;
      readonly role: Reach.MemberRole | null;
    }
  | {
      /** The account holds no reach in the sending Tenant any more. */
      readonly kind: "unsource";
      readonly accountId: number;
    }
  | {
      /**
       * The other way, from an agent's home to a Tenant it's a member of: it has retired, for good,
       * so its membership there ends. Applied only from the home recorded for it.
       */
      readonly kind: "retired";
      readonly accountId: number;
    }
  | {
      /** The sending Tenant invited the account (replacing any for the same target there). */
      readonly kind: "invited";
      readonly accountId: number;
      readonly invitation: Reach.Invitation;
    }
  | {
      /** The invitation is gone: accepted, declined, revoked, or its repository with it. */
      readonly kind: "uninvited";
      readonly accountId: number;
      readonly inviteId: number;
    }
  | {
      /** The account holds a direct grant on the sending Tenant's repository, or its role changed. */
      readonly kind: "granted";
      readonly accountId: number;
      readonly repoId: number;
      readonly role: Reach.Role;
      /** The repository is public there: the home lists the grant to anyone signed in. */
      readonly public: boolean;
    }
  | {
      /** The direct grant is gone: withdrawn, or its repository with it. */
      readonly kind: "ungranted";
      readonly accountId: number;
      readonly repoId: number;
    }
  | {
      /** The account (an agent homed there) acted in the sending Tenant: the feed row, as kept there. */
      readonly kind: "acted";
      readonly accountId: number;
      readonly event: Feed.Item;
    }
  | Reworded;

/** The account's comment or review says something else now, or nothing: its activity follows. */
interface Reworded {
  readonly kind: "reworded";
  readonly accountId: number;
  readonly repoId: number;
  readonly subject: Ingest.Subject;
  readonly excerpt: Excerpt;
}

/** Most items one receive carries. */
const MAX_RECEIVE_ITEMS = 100;

interface ReceiveBody {
  /** The sending Tenant. */
  readonly from: number;
  /** The sender's outbox position of the first item: items apply in order, once. */
  readonly first: number;
  /** At most 100. */
  readonly items: readonly ViewItem[];
}

type ReceiveAnswer =
  | { readonly applied: number }
  | { readonly resendFrom: number };

interface HideBody {
  /** The item hidden: an event's `(tenant, seq)` or a repository. */
  readonly tenantId: number;
  readonly seq: number | null;
  readonly repoId: number | null;
}

interface SourcePut {
  readonly sig: string;
  readonly epoch: number;
}

interface Source {
  readonly sourceId: number;
  /** What the source answered last; null before anything, so a read asks it. */
  readonly sig: string | null;
  readonly epoch: number;
  /** The home account's member role in the source org, as its latest `source` item said; null: it isn't a member, only granted a repository there. */
  readonly role: Reach.MemberRole | null;
}

interface SourcesAnswer {
  /** The first 16 by id. */
  readonly sources: readonly Source[];
  /** How many the account has: more than `sources` holds when it reads more than 16 Tenants. */
  readonly total: number;
}

/** An invitation the home's account holds at another Tenant, where it's accepted or declined. */
interface ReceivedInvitation extends Reach.Invitation {
  /** The inviting Tenant: POST /reach/invitations/:inviteId/accept goes there. */
  readonly tenantId: number;
}

/** `GET /views/invitations`: the principal's received invitations, oldest first, unexpired. */
interface ReceivedAnswer {
  readonly invitations: readonly ReceivedInvitation[];
  /** The next page's `cursor`; null at the end. */
  readonly cursor: string | null;
}

/**
 * `GET /views/repos`: an agent's repositories, or the Tenant's person's, at their home. An agent's
 * chain, which caps them and says who may read, is the home's own record of it (account/chain),
 * never the caller's. A person's are for anyone signed in, filtered to what the viewer can see.
 * Neither lists what an org's membership reaches: that's the org's page.
 */
interface AgentReposQuery {
  readonly accountId: number;
  /** The last page's `next`; null from the start. */
  readonly after: string | null;
  /** 1–100. */
  readonly limit: number;
}

/**
 * One of an agent's repositories. At its home (`effective`), the role the agent acts with, by the
 * rule and capped by its chain. Elsewhere (`effective` false), the role as granted there: the cap
 * the agent's chain puts on it at that Tenant isn't known here, so it's the most the agent may have,
 * never its access; the repository's people page (`limited_by`) has the effective one.
 */
interface AgentRepo {
  readonly repoId: number;
  /** The Tenant the repository is in. */
  readonly tenantId: number;
  readonly role: Reach.Role;
  readonly effective: boolean;
}

interface AgentReposAnswer {
  /** By repoId. */
  readonly repos: readonly AgentRepo[];
  /** The next page's `after`; null at the end. A page may be short, even empty, with more to follow. */
  readonly next: string | null;
}

/** `GET /views/activity`: an agent's activity, at its home, newest first. */
/** The most kinds one activity page filters by. */
const MAX_ACTIVITY_KINDS = 20;

interface ActivityQuery {
  readonly accountId: number;
  /** Only events of these kinds (feed kinds, e.g. "issues.opened"); empty for every kind. */
  readonly kinds: readonly string[];
  /** The last page's `cursor`; null for the newest. */
  readonly cursor: string | null;
  /** 1–100. */
  readonly limit: number;
}

/** An event an agent acted in, with the Tenant whose feed it's from. */
interface ActivityEvent extends Feed.Item {
  readonly tenantId: number;
}

interface ActivityAnswer {
  /** Newest first, by (at, tenantId, seq). */
  readonly events: readonly ActivityEvent[];
  /** The next page, older; null at the end of what's kept. */
  readonly cursor: string | null;
  /**
   * What's kept starts here (ms): activity older than this is gone, so the list ends here, not at
   * the agent's first act. A page says "activity since" this.
   */
  readonly retainedSince: number;
}

export { MAX_ACTIVITY_KINDS, MAX_RECEIVE_ITEMS };
export type {
  ViewItem as Item,
  Reworded,
  ReceiveBody,
  ReceiveAnswer,
  HideBody,
  SourcePut,
  Source,
  SourcesAnswer,
  ReceivedInvitation,
  ReceivedAnswer,
  AgentReposQuery,
  AgentRepo,
  AgentReposAnswer,
  ActivityQuery,
  ActivityEvent,
  ActivityAnswer,
};
