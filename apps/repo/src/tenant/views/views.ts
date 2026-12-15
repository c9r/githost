// The views aspect's contract. Membership reach is pulled at read time from the org's Tenant;
// only direct grants to non-members are pushed, to the reader's home Tenant, as ordered items from
// the granting Tenant's outbox (`views/deliver`). A home keeps `sources`: the orgs it reads, with
// the `(sig, epoch)` the signature cache keys on. A removal clears the person's source at their
// home in the removing request.

import type * as Reach from "../reach/reach.ts";

/** An item from a Tenant's outbox to a reader's home, applied in order. */
type ViewItem =
  | {
      /** A direct grant to a non-member, or its removal (role null). */
      readonly kind: "grant";
      readonly repoId: number;
      readonly accountId: number;
      readonly role: Reach.Role | null;
    }
  | {
      /** The reader became a member of the sending org: it's now a source. */
      readonly kind: "source";
      readonly accountId: number;
    }
  | {
      readonly kind: "unsource";
      readonly accountId: number;
    }
  | {
      /** An invitation for the reader, for "invitations for me" (display only; accepting goes to the sender). */
      readonly kind: "invitation";
      readonly invitation: Reach.Invitation;
    }
  | {
      readonly kind: "invitation-gone";
      readonly inviteId: number;
    };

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

interface Source extends SourcePut {
  readonly sourceId: number;
}

interface SourcesAnswer {
  readonly sources: readonly Source[];
}

export type {
  ViewItem as Item,
  ReceiveBody,
  ReceiveAnswer,
  HideBody,
  SourcePut,
  Source,
  SourcesAnswer,
};
