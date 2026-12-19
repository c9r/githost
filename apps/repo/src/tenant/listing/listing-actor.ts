// The listing aspect's queued work: the pages of its fill past the first (listing-fill-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as ListingFillOps from "./listing-fill-ops.ts";

type ListingMessage = ListingFillOps.FillMessage;

const listingPolicies: Queue.Policies<ListingMessage> = {
  "listing/fill": {
    kind: "must-not-be-lost",
    why: "The only way agents past the first page that a Tenant held before its listing get their rows. Rows only, no calls: it never throws, and queues its own successor in the transaction that moves its cursor.",
    cost: 0,
  },
};

function receiveListingMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  _message: ListingMessage,
): void {
  ListingFillOps.step(access.context, ListingFillOps.FILL_PAGE);
}

export type { ListingMessage as Message };
export { listingPolicies as policies, receiveListingMessage as receive };
