// The git aspect's route table entries (lib's route-table shape): RepoService's, which git calls,
// and RepoDomain's, which RepoService forwards to. Only git's service claims are accepted, for
// fetch or push.
import { FOLLOW_SUBREQUESTS } from "@githost/engine/flights";
import { service, type Route } from "@githost/lib/route-table";

const GIT_ANY = [service(["git"], "fetch"), service(["git"], "push")];

/** RepoService's `/git/*`: the D1 resolve, then the repository's RepoDomain. */
const GIT_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "git",
    method: "POST",
    path: "/git/refs",
    whileStopped: true,
    accepts: GIT_ANY,
    subrequests: 2,
    summary:
      "The advertisement (RefsRequest → RefsResult | Refused): the directory D1, then RepoDomain /git/refs.",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/fetch",
    whileStopped: true,
    accepts: [service(["git"], "fetch")],
    subrequests: 2 + FOLLOW_SUBREQUESTS,
    summary:
      "A fetch (framed FetchHead → NDJSON FetchLines, then the pack): the directory D1, RepoDomain /git/fetch's plan, then the engine: EngineService concat of the stored packs (1); or the build's head on a reader or EngineDomain, its spill to the second reader and its tries after a cut together (HEAD_CALLS), then the flight followed (program clone-via-r2.md): the follow's opens (FOLLOW_OPENS), one R2 GET a part (PARTS_MAX) and R2 HEADs once the engine forgets it (PART_LOOKS). Fixed in @githost/engine/flights, whatever the pack.",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/receive",
    whileStopped: true,
    accepts: [service(["git"], "push")],
    subrequests: 6,
    summary:
      "A push (framed ReceiveHead, then the pack → one ReceiveLine): the directory D1, RepoDomain /git/receive/start, EngineDomain receive-pack with the pack piped, RepoDomain /git/receive/commit. Push hooks add up to two: the leaf's /register for a push that changes the hooks, and its /push when the repository has some.",
  },
];

/** RepoDomain's `/git/*`: can()'s reach is the one call. */
const GIT_OBJECT_ROUTES: readonly Route[] = [
  {
    aspect: "git",
    method: "POST",
    path: "/git/refs",
    whileStopped: true,
    accepts: GIT_ANY,
    subrequests: 1,
    summary:
      "The refs a client sees, HEAD and repo's capabilities: read for upload-pack, write for receive-pack.",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/fetch",
    whileStopped: true,
    accepts: [service(["git"], "fetch")],
    subrequests: 3,
    summary:
      "A fetch's plan and its pack grant (FetchHead → FetchPlan): stored packs to stream, the engine's call, or a refusal. Read is required. 1 call (can()'s reach), except a fork pull's own run's: the engine asked whether this repository holds the wants no ref is at (1), the head's loan (1), and when that's refused, whether this repository holds the run's commit (1).",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/receive/start",
    whileStopped: true,
    accepts: [service(["git"], "push")],
    subrequests: 2,
    summary:
      "A push's start (ReceiveStart → ReceiveStarted): write and each ref authorized (the Tenant's role once), the bytes reserved, the receive opened with its expiry, and the push granted.",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/receive/commit",
    whileStopped: true,
    accepts: [service(["git"], "push")],
    subrequests: 10,
    summary:
      "A push's commit (ReceiveCommit → {report}): when the engine found githost credentials, the owner's login (the directory, 1) and their hashes on githost-credential-leaked (one sendBatch, 1); the rest of the bytes reserved when the pack is bigger than its start reserved (the Tenant, ≤1); then the engine's answer checked, the refs applied with their CAS, the pack recorded and the settle enqueued, in one transaction.",
  },
];

export { GIT_OBJECT_ROUTES, GIT_SERVICE_ROUTES };
