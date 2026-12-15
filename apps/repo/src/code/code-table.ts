// The code aspect's route table entries (lib's route-table shape): RepoService's, which the
// surfaces call, and RepoDomain's, which RepoService forwards to. Only the surfaces' code claims
// are accepted, and auth's `session` (on an agent's seal, `blobs` only: code.ts requireCodeRead).
import { service, type Route } from "@githost/lib/route-table";
import { CODE_READ } from "./code.ts";

const CODE = CODE_READ.map((a) => service(a.iss, a.purpose));

/** RepoService's `/code/:action`: the D1 resolve, RepoDomain, and the engine for a stream. */
const CODE_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "code",
    method: "POST",
    path: "/code/:action",
    accepts: CODE,
    subrequests: 3,
    summary:
      "A code read (CodeReadRequest → CodeAnswered | CodeFailed | Refused; a stream's bytes), or auth's read of a session's files (blobs, on the agent's seal): the directory D1, then RepoDomain /code/:action, which answers a JSON action itself; a blob's or an archive's bytes come from EngineDomain, piped (an archive's built and read back there).",
  },
];

/** RepoDomain's `/code/:action`: can()'s reach, and the engine for a JSON action. */
const CODE_OBJECT_ROUTES: readonly Route[] = [
  {
    aspect: "code",
    method: "POST",
    path: "/code/:action",
    accepts: CODE,
    subrequests: 2,
    summary:
      "A code read, read required (auth's: the agent's own reach): refs resolved by name and Repo state filled in; a JSON action's answer from EngineDomain under a code grant, or a stream's engine call for RepoService to make.",
  },
];

export { CODE_OBJECT_ROUTES, CODE_SERVICE_ROUTES };
