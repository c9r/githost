// A REST call's read for the limits a body names (@githost/rest/limits).
import * as ReadsClient from "@githost/repo/reads";
import type { Readable } from "@githost/rest/limits";
import { serviceClaim } from "../claims/service-claims.ts";
import type { RestCall, RestCaller } from "./rest-ops.ts";

/** Which repositories `caller` reads, on S(api, reads) for its seal. 1 call each time it's asked. */
function readableBy(
  call: RestCall,
  caller: RestCaller & { readonly seal: string },
): Readable {
  return async (names) => {
    const token = await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "reads",
        acting: { kind: "on", seal: caller.seal },
        rid: caller.rid,
      },
      caller.now,
    );
    return await ReadsClient.readable(
      { RepoService: call.env.RepoService, token },
      { names },
    );
  };
}

export { readableBy };
