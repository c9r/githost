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
    system: "apps/api/src/admin/admin-ops.ts:102",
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
    system: "apps/api/src/admin/admin-ops.ts:102",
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
    system: "apps/api/src/admin/admin-ops.ts:84",
    status: "same",
    how: "",
    owner: "plat-fetch",
  },
  {
    id: "E-5",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1163",
    check: "A cookie-authenticated write must be JSON and same-origin (CSRF).",
    system: "apps/api/src/admin/admin-ops.ts:69",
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
    owner: "plat-d1",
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
    owner: "plat-d1",
  },
  {
    id: "E-8",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1539",
    check:
      "The repository list is narrowed to a token's repositories (reader.repos).",
    system: "apps/api/src/admin/admin-ops.ts:64",
    status: "different",
    how: "Moot, as the row says: no token is an administrator here (403 before the list), so there's nothing to narrow.",
    owner: "plat-d1",
  },
  // ---- PUT /api/admin/repos/:r/grants/:login: a backup's collaborators restored ----
  {
    id: "E-9",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:1695",
    check: "Restoring a collaborator's grant is for administrators only (403).",
    system: "apps/api/src/admin/admin-grants.ts:125",
    status: "different",
    how: "Stronger: a person on their own full credential (agents, connectors and tokens 403 first), whom auth's GET /service/site-admin says is one (403); and only api's S(api, admin) opens the Tenant's PUT /reach/restore. apps/api/test/admin.test.ts, apps/repo/test/tenant-domain.test.ts",
    owner: "plat-d1",
  },
  {
    id: "E-10",
    kind: "authorization",
    main: "apps/gateway/src/api.ts:240",
    check:
      "An admin repository route's name must parse (404), the caller is authorized for metadata:read with a write asked fresh (401 on bad credentials, 404 when it can't read).",
    system: "apps/api/src/admin/admin-grants.ts:126",
    status: "different",
    how: "For the grants restore: the name must be owner/name (404) and name a ready repository on the directory's primary (404); the caller is a site administrator (E-9) rather than one authorized for metadata:read, which is stricter. The other /api/admin/repos/:r routes are E-13..E-20's. apps/api/test/admin.test.ts",
    owner: "plat-d1",
  },
  {
    id: "E-11",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1698",
    check:
      "A restored grant's role, ref patterns and paths are parsed and refused when malformed (400).",
    system: "apps/api/src/admin/admin-grants.ts:128",
    status: "different",
    how: "400 for a role outside the five (reader and writer still taken), refs not a list of ref patterns, or malformed paths, checked before any read; the Tenant parses them again (400). Stricter in one case: an empty refs list is refused, as the Tenant refuses it everywhere, where main stored it. apps/api/test/admin.test.ts",
    owner: "plat-d1",
  },
  {
    id: "E-12",
    kind: "validation",
    main: "apps/gateway/src/api.ts:1703",
    check:
      "A restored grant's grantee must exist and not be an organization (404).",
    system: "apps/api/src/admin/admin-grants.ts:151",
    status: "different",
    how: "404 no such user or agent for none, an organization, or a retired person or agent, read on the directory's primary as main's accountsForWrite was; an agent is named owner/name. apps/api/test/admin.test.ts",
    owner: "plat-d1",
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
    owner: "plat-d1",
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
    owner: "plat-d1",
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
    owner: "plat-d1",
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
    owner: "plat-d1",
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
    owner: "plat-d1",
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
    owner: "plat-d1",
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
    owner: "plat-d1",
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

/** The engine, packs and storage: rows to come from the inventory of main's /internal routes inward. */
const ENGINE: readonly Row[] = [];

export const area: Area = {
  id: "engine",
  reviewer: "rev-engine",
  covers:
    "the engine, packs, storage, and the administrators' repository routes (/api/admin/repos/*, pitr, export, mirror, instance, and who is an administrator)",
  inventoried: false,
  rows: [...ADMIN, ...ENGINE],
};
