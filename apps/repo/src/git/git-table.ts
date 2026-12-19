// The git aspect's route table entries (lib's route-table shape): RepoService's, which git calls,
// and RepoDomain's, which RepoService forwards to. Only git's service claims are accepted, for
// fetch or push.
import { COVER_UNFOLLOWED, FOLLOW_SUBREQUESTS } from "@githost/engine/flights";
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
    subrequests: 5 + COVER_UNFOLLOWED + FOLLOW_SUBREQUESTS,
    summary:
      "A fetch (framed FetchHead → NDJSON FetchLines, then the pack): the directory D1, RepoDomain /git/fetch's plan; for a clone that waits for its cover, the cover's flight followed until its first byte (COVER_UNFOLLOWED: its opens, its R2 looks, part 0 and the part fetched ahead) and, when it ends before that byte, RepoDomain's plan again (1); then the engine: a clone's tail beyond its cover, EngineDomain /tail, when the plan has one (1), and EngineService concat of the stored packs (1), which, with a tail, may fail or miss its deadline before its first byte and leave the clone to the build below; or, with no tail to be had or none planned, the build's head on a reader or EngineDomain, its spill to the second reader and its tries after a cut together (HEAD_CALLS), then the flight followed (program clone-via-r2.md): the follow's opens (FOLLOW_OPENS), one R2 GET a part (PARTS_MAX) and R2 HEADs once the engine forgets it (PART_LOOKS). Fixed in @githost/engine/flights, whatever the pack.",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/receive",
    whileStopped: true,
    accepts: [service(["git"], "push")],
    subrequests: 31,
    summary:
      "A push (framed ReceiveHead, then the pack → one ReceiveLine): the directory D1 (1), RepoDomain /git/receive/start (1); a pack of at most 256 KiB is held, a larger one staged: RepoDomain /git/receive/stage (1), its 5 MiB parts to R2 (at most 20 under git's 100 MB body cap, MAX_PUSH_BODY) and the complete, or the abort (1); EngineDomain receive-pack, up to 3 times after a cut (3); push hooks, the leaf's /register and /push (≤ 2); RepoDomain /git/receive/commit (1). 31 at most, whatever the repository.",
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
    rows: { read: 20, written: 4 },
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/fetch",
    whileStopped: true,
    accepts: [service(["git"], "fetch")],
    subrequests: 9,
    summary:
      "A fetch's plan and its pack grant (FetchHead → FetchPlan): stored packs to stream, the engine's call, or a refusal. Read is required. 1 call (can()'s reach), and a loan from each fork pull's head repository whose head it wants (≤ 8, git-fetch.ts MAX_LENT); except a fork pull's own run's: the engine asked whether this repository holds the wants no ref is at (1), the head's loan (1), and when that's refused, whether this repository holds the run's commit (1).",
    rows: { read: 20, written: 0 },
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
    rows: { read: 10, written: 9 },
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/receive/stage",
    whileStopped: true,
    accepts: [service(["git"], "push")],
    subrequests: 1,
    summary:
      "A push's pack outgrew what RepoService holds (ReceiveStage → {uploadId}): its R2 multipart upload made, and recorded on the receive, which owns it until the commit (its expiry aborts it). 410 once the receive has ended.",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/receive/commit",
    whileStopped: true,
    accepts: [service(["git"], "push")],
    subrequests: 3,
    summary:
      "A push's commit (ReceiveCommit → {report}): when the engine found githost credentials, the owner's login (the directory, 1) and their hashes on githost-credential-leaked (one sendBatch, 1); the rest of the bytes reserved when the pack is bigger than its start reserved (the Tenant, ≤1); then the engine's answer checked, the refs applied with their CAS, the pack recorded and the settle enqueued, in one transaction. A refusal for githost tokens writes instead a placeholder for each (≤ 32, each with its 2 index entries: 96) and prunes expired ones (≤ 32, 96).",
    rows: { read: 130, written: 200 },
  },
];

export { GIT_OBJECT_ROUTES, GIT_SERVICE_ROUTES };
