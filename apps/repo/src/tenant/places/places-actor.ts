// The places aspect's queued work: telling a repository that waits that a place is free. Queued in
// the transaction that found one, since the Tenant answers whoever asked first and tells others after.
import { HttpError } from "@githost/lib/http-error";
import type * as Queue from "@githost/lib/queue";
import * as CiClient from "../../ci/ci-client.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import type * as Tenant from "../tenant.ts";

/** Repository `repoId` may ask for places again. */
interface PlacesFreeMessage {
  readonly type: "places/free";
  readonly repoId: number;
}

type PlacesMessage = PlacesFreeMessage;

const placesPolicies: Queue.Policies<PlacesMessage> = {
  "places/free": {
    kind: "may-be-dropped",
    why: "It only saves waiting: a repository with jobs that wait asks again by itself every few minutes. Queued because the answer to whoever asked shouldn't wait for it.",
    cost: 1,
  },
};

async function receivePlacesMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: PlacesMessage,
): Promise<void> {
  const { env } = access.context;
  try {
    await CiClient.placesFree(
      {
        RepoDomain: env.RepoDomain,
        token: await mintRepoSeal(env.SERVICE_KEYS, {
          sub: { kind: "service", purpose: "places", anonymous: true },
          rid: crypto.randomUUID(),
        }),
      },
      message.repoId,
    );
  } catch (error) {
    // A repository that's gone waits for nothing: its wait lapses.
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
  }
}

export type { PlacesMessage as Message };
export { placesPolicies as policies, receivePlacesMessage as receive };
