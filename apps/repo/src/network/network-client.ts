// The Network Domain's typed client (backend-client): repo's own calls, each one subrequest, under
// S(repo, "network"), which the caller mints (mintRepoSeal). A non-2xx answer throws its HttpError.
import {
  type DomainResponse,
  type DomainStub,
  fetchDomain,
  formatAuthorization,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import * as Network from "./network.ts";

/** The namespace and repo's network seal. */
interface NetworkAccess {
  readonly NetworkDomain: { getByName(name: string): DomainStub };
  readonly token: string;
}

async function post(
  access: NetworkAccess,
  networkId: number,
  path: "/borrow" | "/release",
  holding: Network.Holding,
): Promise<DomainResponse> {
  const response = await fetchDomain(
    access.NetworkDomain.getByName(Network.networkName(networkId)),
    "https://network" + path,
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(holding),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/** POST /borrow: `holding.holder` borrows its keys. */
async function borrow(
  access: NetworkAccess,
  networkId: number,
  holding: Network.Holding,
): Promise<void> {
  const response = await post(access, networkId, "/borrow", holding);
  await response.text();
}

/** POST /release: the keys no one holds any longer. */
async function release(
  access: NetworkAccess,
  networkId: number,
  holding: Network.Holding,
): Promise<Network.Released> {
  const response = await post(access, networkId, "/release", holding);
  return await response.json<Network.Released>();
}

export type { NetworkAccess };
export { borrow, release };
