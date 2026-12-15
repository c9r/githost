// The views aspect's contract (org-views-design.md, fed views piece 2). Reach is pulled at read time
// from the Tenant that holds it; what a home keeps is `sources`: the Tenants its accounts read, with
// the `(sig, epoch)` the merge's page cache keys on. Each sending Tenant tells a home in order,
// through its outbox (`views/deliver`), when one of the home's accounts gains or loses reach there.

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
    };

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
  /** The home account's role in the source org, as its latest `source` item said (null: none known). */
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

export { MAX_RECEIVE_ITEMS };
export type {
  ViewItem as Item,
  ReceiveBody,
  ReceiveAnswer,
  HideBody,
  SourcePut,
  Source,
  SourcesAnswer,
  ReceivedInvitation,
  ReceivedAnswer,
};
