// The parity rows for engine, rev-engine's: main's checks and the system's (tests/parity/parity.ts says how
// a row reads and when the area is complete).
//
// Two parts:
// - The administrators' routes: /api/admin/repos/* (list, grants, tree-mirror, reclaim, check,
//   kept/expire), pitr, export, mirror and instance, and how main decides `p.admin`. Accounts and
//   orgs under /api/admin are authority's (authority.ts).
// - The engine, packs and storage: the gateway's /internal routes the Container calls, EngineEgress,
//   the grants and tokens main mints for the engine, the Repo DO's pack list, repack, reclaim,
//   collect and purge, and where the engine crate's own checks differ between the trees.
//
// On project/platform the api Worker serves only /api/admin/signin/links of main's /api/admin
// (apps/api/src/service.ts routeApi); every other admin route answers 404, so each check on those
// routes is missing until its route is ported, or declined with its owner's reason.
import type { Area, Row } from "./parity.ts";

/** A route the system doesn't serve: each of its checks is missing until it's ported or declined. */
const UNPORTED =
  "the system has no such route (apps/api/src/service.ts routeApi answers 404)";

const ADMIN: readonly Row[] = [
  // ---- who is an administrator, on every /api/admin route ----
  {
    id: "E-1",
    kind: "authorization",
    main: "apps/gateway/src/auth/authorize.ts:369",
    check:
      "An administrator is an account with siteAdmin; main doesn't narrow it by token, so a site administrator's fine-grained token is an administrator on admin GETs.",
    system: "apps/api/src/admin/admin-ops.ts:111",
    status: "different",
    how: "Stronger: only a person on a full credential is an administrator (agents, connectors and every fine-grained token get 403); auth's isSiteAdmin (apps/auth/src/account/account-ops.ts:182) says the same.",
    owner: "plat-fetch",
  },
  {
    id: "E-2",
    kind: "authorization",
    main: "apps/gateway/src/auth/credentials.ts:147",
    check:
      "ACCEPTANCE_TOKEN, compared in constant time, is an administrator's credential on every /api/admin route.",
    system: "apps/api/src/acceptance/acceptance.ts:7",
    status: "different",
    how: "Stronger: the acceptance token opens only /acceptance/*, never an administrator's route.",
    owner: "plat-fetch",
  },
  {
    id: "E-3",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1169",
    check:
      "A fine-grained token is refused on every /api write that isn't repository creation, the admin POSTs and PUTs included.",
    system: "apps/api/src/admin/admin-ops.ts:111",
    status: "different",
    how: "Stronger: every admin route the system serves refuses every fine-grained token, reads included.",
    owner: "plat-fetch",
  },
  {
    id: "E-4",
    kind: "rate",
    main: "apps/gateway/src/index.ts:424",
    check:
      "Every /api request is metered, 1 per request, writes toward the secondary limit; 429 past it.",
    system: "apps/api/src/admin/admin-ops.ts:85",
    status: "same",
    how: "",
    owner: "plat-fetch",
  },
  {
    id: "E-5",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1163",
    check: "A cookie-authenticated write must be JSON and same-origin (CSRF).",
    system: "apps/api/src/admin/admin-ops.ts:70",
    status: "different",
    how: "As strong: the api Worker reads only a bearer credential, never a cookie, so there is no ambient credential to forge a request with. A port that lets web call admin routes on a session must bring the rule back.",
    owner: "plat-fetch",
  },
  // ---- GET /api/admin/repos: every repository, for the instance backup ----
  {
    id: "E-6",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1531",
    check:
      "Listing every repository on the instance is for administrators only (403).",
    system: "apps/api/src/admin/admin-lists.ts:55",
    status: "different",
    how: "Stronger: a person on their own full credential (agents, connectors and tokens 403 first), whom auth's GET /service/site-admin says is one (403). apps/api/test/admin.test.ts",
    owner: "plat-record",
  },
  {
    id: "E-7",
    kind: "size",
    main: "apps/gateway/src/api.ts:1532",
    check:
      "The repository list's page is at most 500 (PAGE), resumed by `after`.",
    system: "packages/directory/src/read.ts:865",
    status: "different",
    how: "At most 500 a page, a full page linking the next, as main. The cursor is the last id, not the name: by id, a page is an index range on D1 whatever the instance's size. scripts/backup.ts follows the link, so it reads the same. apps/api/test/admin.test.ts",
    owner: "plat-record",
  },
  {
    id: "E-8",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1539",
    check:
      "The repository list is narrowed to a token's repositories (reader.repos).",
    system: "apps/api/src/admin/admin-ops.ts:111",
    status: "different",
    how: "Moot, as the row says: no token is an administrator here (403 before the list), so there's nothing to narrow.",
    owner: "plat-record",
  },
  // ---- PUT /api/admin/repos/:r/grants/:login: a backup's collaborators restored ----
  {
    id: "E-9",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1695",
    check: "Restoring a collaborator's grant is for administrators only (403).",
    system: null,
    status: "missing",
    how:
      UNPORTED +
      "; scripts/backup.ts restore still PUTs it, so a restored repository comes back without its collaborators.",
    owner: "plat-record",
  },
  {
    id: "E-10",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:240",
    check:
      "An admin repository route's name must parse (404), the caller is authorized for metadata:read with a write asked fresh (401 on bad credentials, 404 when it can't read).",
    system: null,
    status: "missing",
    how:
      UNPORTED +
      " (repoCtx, used by every /api/admin/repos/:r route: grants, tree-mirror, reclaim, check, kept/expire).",
    owner: "plat-record",
  },
  {
    id: "E-11",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1698",
    check:
      "A restored grant's role, ref patterns and paths are parsed and refused when malformed (400).",
    system: null,
    status: "missing",
    how: UNPORTED + ".",
    owner: "plat-record",
  },
  {
    id: "E-12",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1703",
    check:
      "A restored grant's grantee must exist and not be an organization (404).",
    system: null,
    status: "missing",
    how: UNPORTED + ".",
    owner: "plat-record",
  },
  // ---- GET /api/admin/repos/:r/tree-mirror ----
  {
    id: "E-13",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1736",
    check:
      "The tree mirror's state is for administrators only (403), behind E-10.",
    system: null,
    status: "missing",
    how:
      UNPORTED + "; the system has no tree mirror, so declining it is likely.",
    owner: "plat-pack",
  },
  // ---- GET /api/admin/repos/:r/reclaim ----
  {
    id: "E-14",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1752",
    check: "Reclaim's state is for administrators only (403), behind E-10.",
    system: null,
    status: "missing",
    how:
      UNPORTED +
      "; reclaim runs (apps/repo/src/packs/reclaim-ops.ts) but its state has no reader.",
    owner: "plat-pack",
  },
  {
    id: "E-15",
    kind: "size",
    main: "apps/gateway/src/repo.ts:8562",
    check: "Reclaim's state lists at most RECLAIM_STATE_LIST packs.",
    system: null,
    status: "missing",
    how: UNPORTED + ".",
    owner: "plat-pack",
  },
  // ---- GET /api/admin/repos/:r/check: the read-only connectivity check ----
  {
    id: "E-16",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1770",
    check:
      "The connectivity check is for administrators only (403), behind E-10.",
    system: null,
    status: "missing",
    how:
      UNPORTED +
      "; EngineDomain's jobs are repack, scan and rewrite only, so the system can't name objects a storage bug lost (E1's follow-up).",
    owner: "plat-pack",
  },
  {
    id: "E-17",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1772",
    check:
      "A check's id must match ^[A-Za-z0-9-]{1,64}$ (400) before it reaches the engine's checks/<id>.",
    system: null,
    status: "missing",
    how: UNPORTED + ".",
    owner: "plat-pack",
  },
  {
    id: "E-18",
    kind: "reserve",
    main: "apps/gateway/src/repo.ts:8511",
    check:
      "A check sends the repository's object and byte counts, so it runs on an engine class that holds the repository.",
    system: null,
    status: "missing",
    how: UNPORTED + ".",
    owner: "plat-pack",
  },
  // ---- POST /api/admin/repos/:r/kept/expire: an administrator's purge ----
  {
    id: "E-19",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1792",
    check:
      "Expiring a repository's kept tips early (ending the restore window) is for administrators only (403), on a full credential, behind E-10.",
    system: null,
    status: "missing",
    how:
      UNPORTED +
      "; kept tips expire only by their natural window (apps/repo/src/refs/refs-actor.ts), so content pushed by mistake (a secret) can't be purged before it ends.",
    owner: "plat-pack",
  },
  {
    id: "E-20",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1801",
    check:
      "The purge's `before` must be an ISO 8601 time (400) and is clamped to now, so no tip expires ahead of its time.",
    system: null,
    status: "missing",
    how: UNPORTED + ".",
    owner: "plat-pack",
  },
  // ---- POST /api/admin/pitr: a Durable Object's point-in-time recovery ----
  {
    id: "E-21",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1820",
    check:
      "Point-in-time recovery of a repository's or account's object is for administrators only (403), on a full credential.",
    system: null,
    status: "missing",
    how:
      UNPORTED +
      "; scripts/backup.ts still calls it, and the system has no other way to recover a corrupted Domain.",
    owner: "plat-record",
  },
  {
    id: "E-22",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1822",
    check:
      "Recovery's object is repo or account (400); the old registry is refused with a pointer to D1 time travel.",
    system: null,
    status: "missing",
    how: UNPORTED + ".",
    owner: "plat-record",
  },
  {
    id: "E-23",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1831",
    check:
      "Recovery names a non-empty bookmark or a parseable ISO 8601 time (400).",
    system: null,
    status: "missing",
    how: UNPORTED + ".",
    owner: "plat-record",
  },
  {
    id: "E-24",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1847",
    check:
      "Recovery's repository is owner/name within 200 characters, its account within 100 (400).",
    system: null,
    status: "missing",
    how: UNPORTED + ".",
    owner: "plat-record",
  },
  {
    id: "E-25",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1857",
    check:
      "A recovery the storage refuses (no history, past 30 days) answers 422 with the reason, not 500.",
    system: null,
    status: "missing",
    how: UNPORTED + ".",
    owner: "plat-record",
  },
  // ---- POST /api/admin/mirror/sync ----
  {
    id: "E-26",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1261",
    check:
      "Syncing D1's read copies is for administrators only, and never a fine-grained token's (403).",
    system: null,
    status: "missing",
    how:
      UNPORTED +
      "; scripts/system.ts applies D1's migrations at deploy instead, so declining it is likely, with docs/selfhost/deploy.md's step changed.",
    owner: "plat-record",
  },
  // ---- GET /api/admin/export/accounts ----
  {
    id: "E-27",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1516",
    check:
      "Exporting every account is for administrators only (403), a page of at most 500.",
    system: "apps/api/src/admin/admin-lists.ts:85",
    status: "different",
    how: "Administrators as E-6; a page of at most 500 by login, linking the next. People and organizations from the directory's primary; agents aren't in it (their owners' Account objects hold them), and backup.ts's per-account reads (GET /api/admin/accounts/:name and the rest) aren't served yet. apps/api/test/admin.test.ts",
    owner: "plat-record",
  },
  // ---- PUT /api/admin/instance ----
  {
    id: "E-28",
    kind: "authorization",
    main: "apps/gateway/src/signin/api.ts:131",
    check: "Naming the instance is for administrators only (403).",
    system: "apps/auth/src/signin/signin-service.ts:57",
    status: "same",
    how: "",
    owner: "plat-retire",
  },
  {
    id: "E-29",
    kind: "validation",
    main: "apps/gateway/src/signin/api.ts:134",
    check: "An instance name is 1 to 60 characters (400).",
    system: "apps/auth/src/signin/signin-ops.ts:109",
    status: "same",
    how: "",
    owner: "plat-retire",
  },
  // ---- /api/dev/r2: the test clock's storage door ----
  {
    id: "E-30",
    kind: "authorization",
    main: "apps/gateway/src/index.ts:127",
    check:
      "The dev storage door (/api/dev/r2) answers only with DEV_CLOCK set and the acceptance token, and puts only keys shaped packs/<repo>/<id>.pack.",
    system: null,
    status: "missing",
    how: "The system has no dev storage door at all; nothing to guard, so declining it is likely.",
    owner: "plat-pack",
  },
];

/** A row of the engine part: main's location is under apps/gateway/src/ unless it names crates/. */
function e(
  n: number,
  kind: Row["kind"],
  main: string,
  check: string,
  system: string | null,
  status: Row["status"],
  how: string,
  owner = "plat-pack",
  finding?: string,
): Row {
  return {
    id: `E-${String(n)}`,
    kind,
    main: main.startsWith("crates/") ? main : `apps/gateway/src/${main}`,
    check,
    system,
    status,
    how,
    owner,
    ...(finding !== undefined ? { finding } : {}),
  };
}

/** The engine crate on main carries fixes the system's copy, forked at ed2477a28, never took. */
const UNCARRIED = "main's engine crate has it and the system's copy doesn't (forked before it landed)";

/**
 * The engine, packs and storage, from main's /internal routes and engine calls inward. Push and
 * import admission (the body caps, the plan's reserve, the push deadline, refs/for, imports) are
 * git's rows (git.ts), not repeated here.
 */
const ENGINE: readonly Row[] = [
  // ---- the Container's door out: /internal, egress tokens and grants ----
  e(31, "authorization", "index.ts:433", "/internal/ answers 404 on the public route.", "apps/engine/src/index.ts:53", "same", ""),
  e(32, "authorization", "internal.ts:69", "An egress call carries a verified egress token, and its path is confined to /internal/packs, /search or /imports.", "apps/engine/src/egress.ts:100", "same", ""),
  e(33, "authorization", "internal.ts:79", "INTERNAL_SECRET opens every /internal key, unscoped.", "apps/engine/src/egress.ts:101", "different", "Stronger: there is no secret door; only an egress token, scoped to its repository, opens anything."),
  e(34, "authorization", "internal.ts:60", "A CI dispatch token opens /internal/ci/ only.", "apps/engine/src/index.ts:19", "different", "As strong: runners aren't ported, and RunnerDomain answers 503, so nothing opens."),
  e(35, "authorization", "internal.ts:91", "An egress write goes only under the token's own prefix; a read there, or under a prefix a valid grant names.", "apps/engine/src/egress.ts:117", "same", ""),
  e(36, "validation", "internal.ts:108", "An import object is <repo>/<uuid>.", "apps/engine/src/egress.ts:136", "same", ""),
  e(37, "validation", "internal.ts:116", "Pack, archive and search segment keys have their shapes.", "apps/engine/src/egress.ts:142", "same", ""),
  e(38, "size", "internal.ts:129", "A single put, and each multipart part, is 1 to PART (64 MiB) bytes with its length declared.", "apps/engine/src/egress.ts:161", "same", ""),
  e(39, "reserve", "internal.ts:155", "Each multipart upload is owned with a deadline, and abandoned ones are aborted, a bounded number a turn.", "apps/engine/src/egress.ts:187", "same", ""),
  e(40, "authorization", "engine-auth.ts:197", "An egress token is HMAC-verified, at most 16384 characters, well formed, and unexpired.", "apps/engine/src/egress-auth.ts:203", "same", ""),
  e(41, "authorization", "engine-auth.ts:170", "A read grant is HMAC(id|prefix), compared in constant time, its prefix ^[A-Za-z0-9._-]{1,200}$.", "apps/engine/src/egress-auth.ts:186", "same", ""),
  e(42, "validation", "engine-auth.ts:31", "An egress token lasts 6 hours.", "apps/engine/src/egress-auth.ts:28", "same", ""),
  e(43, "authorization", "budget.ts:94", "Egress is minted per call for the repository in the path, with read grants only for the prefixes the call names.", "apps/engine/src/engine-domain.ts:1030", "same", ""),
  e(44, "authorization", "budget.ts:99", "The engine's inbound key is HMAC-derived, never the secret, and caller-set egress headers are stripped.", "apps/engine/src/engine-domain.ts:1066", "same", ""),
  e(45, "authorization", "budget.ts:126", "An engine call that names no repository is refused (no shared Container).", "apps/engine/src/engine-domain.ts:462", "same", ""),
  e(46, "authorization", "crates/engine/src/main.rs:381", "The engine compares its inbound secret in constant time; an empty key opens nothing.", "crates/engine/src/main.rs:299", "same", ""),
  e(47, "authorization", "container.ts:97", "The Container has no internet, and only derived keys in its environment.", "apps/engine/src/engine-domain.ts:1219", "same", ""),
  // ---- sizing, sheds and timeouts ----
  e(48, "rate", "container.ts:126", "A Container the platform won't start is a 503 with Retry-After 5, retryable by git and monitors.", null, "missing", "startContainer throws a plain Error (apps/engine/src/container-start.ts:70), which EngineDomain answers as a bare 500 with no Retry-After: a shed reads as a server fault."),
  e(49, "rate", "engine-up.ts:25", "A local engine that isn't up is a 503 with Retry-After.", null, "missing", "Its fetch throws, and the caller gets a 500; local development only."),
  e(50, "size", "engine-size.ts:166", "The engine class is picked by objects and bytes, restarted when outgrown, and its object limit sent on every call.", "apps/engine/src/engine-size.ts:166", "same", ""),
  e(51, "size", "container.ts:147", "A push the class can't hold (x-githost-needs-objects) keeps the count and stops the Container for a larger class.", "apps/engine/src/engine-domain.ts:1141", "same", ""),
  e(52, "rate", "container.ts:201", "The Container restarts once half its memory of push bytes has been ingested.", "apps/engine/src/engine-domain.ts:1266", "same", ""),
  e(53, "size", "budget.ts:151", "An engine answer declaring more than 100 MiB is refused.", "apps/engine/src/engine-client.ts:59", "different", "As strong: JSON answers are read within 16 MiB (jsonWithin); the bodies streamed are capped by the engine itself (raw blobs at 100 MB, archives at MAX_ARCHIVE_BYTES, in the shared crate)."),
  e(54, "size", "index.ts:609", "Each invocation's subrequests are within a fixed budget, for Engine and EngineEgress.", "apps/engine/src/routes.ts:39", "same", ""),
  e(55, "rate", "crates/engine/src/main.rs:128", "Every engine call to the gateway's egress fails after 120 s without progress, 30 s to connect.", null, "missing", UNCARRIED + " (gateway_http): the system's calls use ureq's plain agent with no timeout (crates/engine/src/main.rs:164 and the Upload calls), so an egress that stalls holds a receive's thread and its Using lock forever, and the push behind it hangs."),
  e(56, "rate", "crates/engine/src/main.rs:199", "An upload-pack answer whose reader stops reading fails after 120 s (SEND_STALL).", null, "missing", UNCARRIED + ": a client that stops reading holds its thread and every pack retired since, so they never leave the disk; enough of them exhaust threads and disk."),
  e(57, "size", "crates/engine/src/main.rs:181", "At start and first use, the engine deletes tmp and pack-cache leftovers an hour old from a process that died.", null, "missing", UNCARRIED + " (sweep_tmp, sweep_leftovers): a Container killed mid-push keeps its scratch on a disk that survives, and repeated kills fill the class's reserve."),
  e(58, "validation", "crates/engine/src/main.rs:286", "Every engine answer reads its request's body to the end first, so a chunked body's tail never stays in a kept-alive connection.", null, "missing", UNCARRIED + " (036cbc8b0, answer and writer): EngineDomain sends receive bodies as streams, chunked, and the system's respond paths don't drain; githost.ai saw random bare 400s on pushes, searches and logs from exactly this."),
  // ---- the engine's reads, by the size of what they read ----
  e(59, "size", "crates/engine/src/api.rs:375", "A tree diff lists at most 3000 changes, never loads a side over 4 MiB, and reads at most 64 MiB a page.", null, "missing", UNCARRIED + " (MAX_CHANGES, FILE_SIZE, the page budget): the system's changed_files (crates/engine/src/code.rs:583) reads every blob whole, so a commit of large generated files runs the engine out of memory."),
  e(60, "size", "crates/engine/src/code.rs:863", "git/trees stops at 7 MB of entries, answering truncated.", null, "missing", UNCARRIED + " (MAX_TREE_BYTES): the system stops only at 100,000 entries, about 23 MB, past engine-client's 16 MiB JSON cap, so a large recursive tree is an error, not GitHub's truncated answer."),
  // ---- what a push's answer is taken to mean ----
  e(61, "validation", "git.ts:768", "An engine answer without `used` is taken to rely on every listed pack.", null, "missing", "engine-client.ts:209 reads a missing `used` as none, so the rewritten-pack refusal (E-64) passes vacuously; latent while the engine always sends it.", "plat-pack", "E3"),
  e(62, "validation", "git.ts:690", "An engine answer without a duplicates count is taken to overlap (1).", null, "missing", "engine-client.ts:207 reads it as 0, so a pack would be listed clean with its cut; latent while the engine always sends it."),
  e(63, "validation", "git.ts:692", "A pushed pack overlaps when a pack was listed since the engine's check: `known` is every pack the push was sent.", null, "missing", "git-receive.ts:501 passes the answer's `used`, the packs the check relied on (crates/engine/src/main.rs:1718), so in a repository of two or more packs most pushes are flagged duplicates: the cut dropped, clones built by the engine, a repack queued after nearly every push.", "plat-pack", "E5"),
  e(64, "validation", "repo.ts:5235", "A push whose used packs include one a rewrite replaced (reclaim_gone) is refused as stale.", "apps/repo/src/git/git-receive.ts:396", "same", "", "plat-pack", "E3"),
  e(65, "validation", "repo.ts:5247", "Each ref moves only if it is still at the push's old value.", "apps/repo/src/git/git-receive.ts:471", "same", ""),
  e(66, "validation", "repo.ts:5288", "A pushed pack is listed only if some ref applied; otherwise it's deleted.", "apps/repo/src/git/git-receive.ts:537", "same", ""),
  // ---- repack, reclaim and collection ----
  e(67, "rate", "repo.ts:2409", "One pack engine call per alarm turn: repack, else reclaim, else an orphan page.", "apps/repo/src/packs/jobs-ops.ts:94", "same", ""),
  e(68, "size", "packstore.ts:156", "The merge cap is 4 GiB unless the operator sets REPACK_MAX_BYTES.", null, "missing", "The system's cap is a constant (apps/repo/src/packs/plan.ts): an operator who sized a small engine disk can't lower it. Declining is reasonable if classes are sized by it, with the reason."),
  e(69, "validation", "repo.ts:3227", "No repack starts while a rewrite is under way, across its 202 polls and re-collects (reclaim_job).", null, "missing", "jobs-ops.ts:94 blocks only while a job runs or is reported; between a rewrite's re-collect steps a repack can start. E1's fix (the `older` check) keeps that safe, but the rewrite's output is then thrown away, and a busy repository can starve reclaim.", "plat-pack", "E1"),
  e(70, "validation", "repo.ts:3258", "A repack swaps only if every merged input is still listed.", "apps/repo/src/packs/jobs-ops.ts:242", "same", ""),
  e(71, "validation", "repo.ts:3585", "A rewrite outlives the call that started it: the engine runs it, and the alarm collects it by key.", null, "missing", "EngineDomain holds a job only through waitUntil (engine-domain.ts runJob), which the platform cuts at 15 minutes, against repo's 30-minute deadline: a long repack or scan of a large repository never lands. E2 (1) holds restarts for it; E2 (2) moves it to an alarm that polls by job id.", "plat-pack", "E2"),
  e(72, "size", "git.ts:232", "A clone streams stored packs only up to 32 GiB in all (MAX_STREAM_BYTES); past it the engine serves it.", null, "missing", "apps/repo/src/packs/plan.ts:38 planClone has no byte bound: a single frozen pack over the Worker's reach (an imported 40 GB one) makes every clone a concat the runtime cuts, and git reports early EOF."),
  e(73, "size", "packstore.ts:8", "A streamed clone is at most 8 packs, and under 2^32 objects.", "apps/repo/src/packs/plan.ts:16", "same", ""),
  e(74, "validation", "repo.ts:688", "A rewrite's output is valid only while its pick and every older pack are listed.", "apps/repo/src/packs/reclaim-ops.ts:183", "same", "", "plat-pack", "E1"),
  e(75, "validation", "repo.ts:3636", "A root that moved during a rewrite is re-collected, never swapped.", "apps/repo/src/packs/reclaim-ops.ts:372", "same", ""),
  e(76, "rate", "repo.ts:657", "A reclaim scan runs at most once a day, retried after 10 minutes.", "apps/repo/src/packs/reclaim-ops.ts:48", "same", ""),
  e(77, "validation", "repo.ts:3667", "A replaced pack is kept among the last 32 rewritten and on the forget list.", "apps/repo/src/packs/packs-sql.ts:330", "same", "", "plat-pack", "E3"),
  e(78, "authorization", "repo.ts:3777", "A rewrite picks among the live packs.", "apps/repo/src/packs/reclaim-ops.ts:138", "different", "Stronger: only the repository's own packs, never a borrowed one."),
  e(79, "validation", "repo.ts:579", "Garbage is deleted at least 15 minutes after it's recorded, at most 1000 a call.", "apps/repo/src/packs/packs-sql.ts:161", "same", ""),
  e(80, "validation", "repo.ts:3970", "Garbage a live export snapshot lists waits for the export.", null, "missing", "Moot while export isn't ported; it comes back with export, or is declined with it."),
  e(81, "authorization", "repo.ts:3979", "In a fork network, only what the ledger says nobody holds is deleted, at most 1000 keys.", "apps/repo/src/packs/collect-ops.ts:73", "same", ""),
  e(82, "validation", "repo.ts:3908", "A daily sweep lists R2 packs no row names, older than a day, and collects them.", null, "missing", "The system records a receive's key before its put, so pushes leave none, but nothing collects an object a lost job wrote (a repack's or rewrite's output whose report never came: E2), and it stays forever. Port the sweep or show every writer records its key first."),
  e(83, "validation", "repo.ts:1781", "A deleted repository's purge waits 15 minutes.", "apps/repo/src/packs/packs-actor.ts:172", "same", ""),
  e(84, "authorization", "repo.ts:1782", "A purge deletes networked packs by the ledger, and sweeps the repository's packs/ and search/.", "apps/repo/src/packs/packs-actor.ts:188", "same", ""),
  e(85, "size", "repo.ts:3188", "A purge page lists and deletes at most 1000.", "apps/engine/src/service.ts:247", "same", ""),
  e(86, "validation", "repo.ts:8417", "A fork's storage starts only on a target with no packs, refs or parent.", "apps/repo/src/forks/forks-service.ts:121", "same", ""),
  // ---- search ----
  e(87, "validation", "search/repo.ts:626", "An index manifest swaps only if it's still at the expected one; otherwise the fresh segments are garbage.", "apps/repo/src/search/search-ops.ts:190", "same", ""),
  e(88, "validation", "search/repo.ts:594", "Superseded segments are deleted after 15 minutes, at most 1000 a call.", "apps/repo/src/packs/packs-sql.ts:167", "same", ""),
  e(89, "authorization", "search/api.ts:141", "A search reads other repositories' segments only under grants.", "apps/engine/src/engine-domain.ts:245", "different", "Stronger: a query reads only its own repository's segments, at most twice MAX_SEGMENTS."),
  e(90, "size", "search/api.ts:85", "per_page is at most 100, and (page-1)×per_page under 1000.", "apps/repo/src/code/code-ops.ts:427", "same", ""),
  e(91, "rate", "search/consumer.ts:178", "A queue invocation indexes at most 2 repositories.", "apps/repo/src/search/search-ops.ts:102", "different", "As strong: indexing is a job per repository on its own Domain, so there's no cross-repository batch to bound."),
  // ---- code reads through the engine ----
  e(92, "authorization", "code/routes.ts:2", "The caller may read the repository before any engine call.", "apps/repo/src/code/code-routes.ts:66", "same", ""),
  e(93, "size", "code/routes.ts:82", "A tree listing's limit is at most 10,000.", "apps/repo/src/code/code-ops.ts:64", "same", ""),
  e(94, "size", "code/routes.ts:291", "A history's limit is at most 500.", "apps/repo/src/code/code-ops.ts:550", "same", ""),
  e(95, "size", "provenance/store.ts:99", "A provenance join is at most 2000.", "apps/repo/src/code/code-ops.ts:66", "same", ""),
  e(96, "size", "repo.ts:313", "A server-side commit has at most 100 files and 1 MiB.", "apps/repo/src/commits/commits.ts:6", "same", ""),
];

export const area: Area = {
  id: "engine",
  reviewer: "rev-engine",
  covers:
    "the engine, packs, storage, and the administrators' repository routes (/api/admin/repos/*, pitr, export, mirror, instance, and who is an administrator)",
  inventoried: true,
  rows: [...ADMIN, ...ENGINE],
};
