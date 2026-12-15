// A REST call's read for the limits a body names (@githost/rest/limits).
import * as ReadsClient from "@githost/repo/reads";
import type { Readable } from "@githost/rest/limits";
import { serviceClaim } from "../claims/service-claims.ts";
import type { RestCall, RestCaller } from "./rest-ops.ts";

/** Of these repositories, by name or id, those `caller` reads, on S(api, reads) for its seal. 1 call. */
async function readableOf(
  call: RestCall,
  caller: RestCaller & { readonly seal: string },
  asked: ReadsClient.ReadableBody,
): Promise<ReadsClient.ReadableAnswer> {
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
    asked,
  );
}

/** Which repositories `caller` reads by name, for a body that names them. 1 call each time it's asked. */
function readableBy(
  call: RestCall,
  caller: RestCaller & { readonly seal: string },
): Readable {
  return async (names) => await readableOf(call, caller, { names });
}

export { readableBy, readableOf };
