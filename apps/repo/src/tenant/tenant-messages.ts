// The Tenant Domain's actor queue: every aspect's messages, dispatched by type (backend-actor):
// places' word that one is free, reach's members' logins, retention's scheduled prune, usage's
// notices to auth, and views' deliveries to homes.
// directory's archived backfill, places' word that one is free, reach's members' logins, retention's scheduled prune, stops' visits,
import type * as Queue from "@githost/lib/queue";
import * as DirectoryActor from "./directory/directory-actor.ts";
import * as FactsActor from "./facts/facts-actor.ts";
import * as IngestActor from "./ingest/ingest-actor.ts";
import * as ListingActor from "./listing/listing-actor.ts";
import * as PlacesActor from "./places/places-actor.ts";
import * as ReachActor from "./reach/reach-actor.ts";
import * as RetentionActor from "./retention/retention-actor.ts";
import type * as Tenant from "./tenant.ts";
import * as UsageActor from "./usage/usage-actor.ts";
import * as ViewsActor from "./views/views-actor.ts";

type TenantMessage =
  | DirectoryActor.Message
  | FactsActor.Message
  | IngestActor.Message
  | ListingActor.Message
  | PlacesActor.Message
  | ReachActor.Message
  | RetentionActor.Message
  | UsageActor.Message
  | ViewsActor.Message;

async function receiveTenantMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: TenantMessage,
): Promise<void> {
  // By the whole type, which narrows the message for each aspect's receiver.
  switch (message.type) {
    case "directory/archived":
      return DirectoryActor.receive(access, message);
    case "facts/write":
      return FactsActor.receive(access, message);
    case "ingest/replay":
      IngestActor.receive(access, message);
      return;
    case "listing/fill":
    case "listing/spend":
      ListingActor.receive(access, message);
      return;
    case "places/free":
      return PlacesActor.receive(access, message);
    case "reach/logins":
    case "reach/member-left":
    case "reach/forget":
    case "reach/invited":
      return ReachActor.receive(access, message);
    case "retention/prune":
      return RetentionActor.receive(access, message);
    case "usage/notice":
      return UsageActor.receive(access, message);
    case "views/deliver":
    case "views/agent-reach":
      return ViewsActor.receive(access, message);
    default: {
      // The union is exhaustive at compile time; a stored payload isn't.
      const unknown: never = message;
      throw new Error(
        "Unknown actor-queue message: " + JSON.stringify(unknown),
      );
    }
  }
}

const tenantPolicies: Queue.Policies<TenantMessage> = {
  ...DirectoryActor.policies,
  ...FactsActor.policies,
  ...IngestActor.policies,
  ...ListingActor.policies,
  ...PlacesActor.policies,
  ...ReachActor.policies,
  ...RetentionActor.policies,
  ...UsageActor.policies,
  ...ViewsActor.policies,
};

export type { TenantMessage as Message };
export { tenantPolicies as policies, receiveTenantMessage as receive };
