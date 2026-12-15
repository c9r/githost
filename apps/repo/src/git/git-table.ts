// The git aspect's route table entries (lib's route-table shape): RepoService's, which git calls,
// and RepoDomain's, which RepoService forwards to. Only git's service claims are accepted, for
// fetch or push.
import { service, type Route } from "@githost/lib/route-table";

const GIT_ANY = [service(["git"], "fetch"), service(["git"], "push")];

/** RepoService's `/git/*`: the D1 resolve, then the repository's RepoDomain. */
const GIT_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "git",
    method: "POST",
    path: "/git/refs",
    accepts: GIT_ANY,
    subrequests: 2,
    summary:
      "The advertisement (RefsRequest → RefsResult | Refused): the directory D1, then RepoDomain /git/refs.",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/fetch",
    accepts: [service(["git"], "fetch")],
    subrequests: 4,
    summary:
      "A fetch (framed FetchHead → NDJSON FetchLines, then the pack): the directory D1, RepoDomain /git/fetch's plan, then EngineService concat, or EngineDomain upload-pack and EngineService tmp.",
  },
];

/** RepoDomain's `/git/*`: can()'s reach is the one call. */
const GIT_OBJECT_ROUTES: readonly Route[] = [
  {
    aspect: "git",
    method: "POST",
    path: "/git/refs",
    accepts: GIT_ANY,
    subrequests: 1,
    summary:
      "The refs a client sees, HEAD and repo's capabilities: read for upload-pack, write for receive-pack.",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/fetch",
    accepts: [service(["git"], "fetch")],
    subrequests: 1,
    summary:
      "A fetch's plan and its pack grant (FetchHead → FetchPlan): stored packs to stream, the engine's call, or a refusal. Read is required.",
  },
];

export { GIT_OBJECT_ROUTES, GIT_SERVICE_ROUTES };
