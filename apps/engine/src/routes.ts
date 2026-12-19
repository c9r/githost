// The engine Worker's route table (lib's route-table.ts; program system-design.md, "Depth and
// subrequests, by construction"): what one invocation of each of its entries makes at most.
// EngineService (index.ts, service.ts) serves repo's streams and storage; EngineDomain
// (engine-domain.ts) fronts each repository's Container; EngineEgress (egress.ts) is the
// Container's way out, one R2 call per request. config's `limits.subrequests` for the engine is the
// most of these (resources.ts). Plain data: config reads it, and the code takes its caps from here,
// so a bound can't drift from what the code does.
//
// Each call to the Container may start it first and ask /health until it answers: HEALTH_TRIES
// times at most, waiting longer after each (HEALTH_WAITS_MS), so a slow start costs time, never
// subrequests.
import {
  maxSubrequests,
  packs,
  service,
  type Method,
  type ObjectRows,
  type Route,
} from "@githost/lib/route-table";

/** Most packs a clone streams beside a cover (its packs since): RepoDomain's stream plans. */
const MAX_CONCAT = 8;

/**
 * Most R2 gets one POST /packs/concat makes, its route's declared subrequests (below): a key's
 * one, a parted pack's one a part. A clone streams a base and a rest, each a cover that may be
 * parted (at most COVER_PARTS_MAX parts: RepoDomain sizes a cover's parts so, cover-flight.md), and
 * the packs since: 2 × 20 + MAX_CONCAT. A clone streamed from the stored packs alone, with no cover,
 * makes one get a pack: as many as this (repo's MAX_CLONE_PACKS). RepoDomain plans no stream past
 * it; that clone's pack is built by the engine, or a cover.
 */
const MAX_CONCAT_GETS = 2 * 20 + MAX_CONCAT;

/**
 * What a Container's start waits after each /health that didn't answer, doubling from 100 ms to
 * 6.4 s: about 32 s in all, as long as the 300 tries 100 ms apart that it replaces, in 10 fetches.
 */
const HEALTH_WAITS_MS: readonly number[] = [
  100, 200, 400, 800, 1600, 3200, 6400, 6400, 6400, 6400,
];

/** How many times a Container's start asks /health before giving up. */
const HEALTH_TRIES = HEALTH_WAITS_MS.length;

/**
 * One call to the Container (engine-domain.ts send): the call, after a start's three control calls
 * (interceptOutboundHttp, start, setInactivityTimeout; counted, though Cloudflare may not) and its
 * health checks. Locally the native stand-in takes 1.
 */
const SEND = 1 + 3 + HEALTH_TRIES;

/** A forwarded call (engine-domain.ts forward): the packs to forget, when any, then the call. */
const FORWARD = 2 * SEND;

const SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "backup",
    method: "GET",
    path: "/backup",
    accepts: [service(["api"], "backup")],
    subrequests: 1,
    summary:
      "The scheduled backup for a site administrator (api checked with auth): BackupDomain.status (1). {running, last, report} (lib's backup-run.ts); the report names repositories.",
  },
  {
    aspect: "backup",
    method: "POST",
    path: "/backup/run",
    accepts: [service(["api"], "backup")],
    subrequests: 1,
    summary:
      "Start the scheduled backup now (?force=1 passes over the schedule, never over a run that's going): BackupDomain.run (1). {started: true, sha} or {started: false, why}, in the cron's words.",
  },
  {
    aspect: "backup",
    method: "GET",
    path: "/instance",
    accepts: [service(["api"], "backup")],
    subrequests: 1,
    summary:
      "The instance's line for a site administrator (api checked with auth; program#393): this engine's version and when it was uploaded, and BackupDomain.instance (1): the newest verified run in counts, whether one runs, the last deploy recorded. {version, deployed_at, backup, backup_running, deploy} (lib's backup-run.ts InstanceStatus), times in epoch ms.",
  },
  {
    aspect: "backup",
    method: "POST",
    path: "/instance/deploy",
    accepts: [service(["api"], "backup")],
    subrequests: 1,
    summary:
      'A deploy, as the deploying tool records it at its end: {version, outcome: "held" | "rolled_back", why} (lib\'s parseDeploy; why a sentence when it rolled back, else null), kept by BackupDomain.deployed (1). 201 the record with its at; 400 another shape; 413 past 4 KB.',
  },
  {
    aspect: "plan",
    method: "POST",
    path: "/plan/start",
    accepts: [service(["repo"], "ci.plan")],
    subrequests: 0,
    summary:
      "Which of a commit's workflows an event starts, each with its jobs: {files, event, commit?, only?, changedRead?, changed?} (plan.ts). Pure: no secret's value comes in. {ok} or {error}, which is final.",
  },
  {
    aspect: "plan",
    method: "POST",
    path: "/plan/step",
    accepts: [service(["repo"], "ci.plan")],
    subrequests: 0,
    summary:
      "What a run does next, from its workflow file and its jobs as they stand: {path, source, github, inputs, vars, cancelled, jobs} (plan.ts). {ok} or {error}, which is final.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/concat",
    accepts: [packs],
    subrequests: MAX_CONCAT_GETS,
    summary:
      "The grant's packs back to back: one ranged R2 get a key, one a part of a parted pack, at most MAX_CONCAT_GETS. Framed, a clone's tail (POST /tail, at most MAX_TAIL_BYTES) follows the request and its entries the packs': no get of its own.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/delete",
    accepts: [packs],
    subrequests: 2,
    summary:
      "At most MAX_DELETE keys, each pack's index with it: one batched R2 delete, or two past R2's 1,000 keys a call.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/list",
    accepts: [packs],
    subrequests: 1,
    summary: "One R2 list page; the caller pages, one invocation each.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/put",
    accepts: [packs],
    subrequests: 2,
    summary:
      "One R2 put of a framed pack of at most MAX_PUT bytes, and one of its index when it comes with one.",
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/put",
    accepts: [packs],
    subrequests: 1,
    summary:
      "One R2 put of a framed CI job log of at most MAX_LOG bytes (a live part, `…/parts/<seq>`, at most MAX_LOG_PART), at the one key its log grant names.",
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/range",
    accepts: [packs],
    subrequests: 1,
    summary:
      "One ranged R2 get of at most MAX_LOG_RANGE bytes of the log its log grant names.",
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/get",
    accepts: [packs],
    subrequests: 1,
    summary:
      "One R2 get of the whole log its log grant names (at most MAX_LOG bytes), streamed with its length.",
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/parts",
    accepts: [packs],
    subrequests: 6,
    summary:
      'A running job\'s live log parts, one R2 get each: 1 to LIVE_PAGE (6) part keys (`ci/<repo>/logs/<job>/parts/<seq>`), exactly those its log grant names. {texts}, "" for a part not stored.',
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/delete",
    accepts: [packs],
    subrequests: 1,
    summary:
      "One batched R2 delete of at most MAX_LOG_DELETE (1000) CI logs, live log parts and logs ZIPs, exactly the keys its log grant names (repo's ci/prune).",
  },
];

const DOMAIN_ROUTES: readonly Route[] = [
  ...(
    ["receive-pack", "upload-pack", "tail", "warm", "import", "adopt"] as const
  ).map((action): Route => ({
    aspect: "engine",
    method: "POST",
    path: "/" + action,
    accepts: [packs],
    subrequests: FORWARD,
    // send() writes the repository's size when the call grows it (a push), and the running
    // Container's kid when it started before EngineDomain kept one: two kv rows at most.
    rows: { read: 20, written: 2 },
    summary: "Forwarded to the repository's Container (FORWARD).",
  })),
  {
    aspect: "engine",
    method: "POST",
    path: "/revive",
    accepts: [packs],
    subrequests: SEND,
    // send() writes the running Container's kid when it started before EngineDomain kept one.
    rows: { read: 20, written: 2 },
    summary:
      "Packs put back (the update's guard): the Container lifts their tombstones and retires the grant's forget list in one call (its /forget), and says which it lifted.",
  },
  {
    aspect: "engine",
    method: "POST",
    path: "/flight/follow",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A flight's events from a part on, under a follow grant (or the fetch's own): forwarded to the repository's Container (FORWARD). Only part numbers pass, never a pack's bytes.",
    // Forwarded through send(), as the actions above: its size and kid writes.
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "code",
    method: "POST",
    path: "/code/:action",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A code read, forwarded to the Container (FORWARD); archive's is below.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "code",
    method: "POST",
    path: "/code/archive",
    accepts: [packs],
    subrequests: 2 * (FORWARD + 1) + 1,
    summary:
      "Built, then once more forced if its tmp object is gone: each pass a FORWARD and an R2 head; then the get it streams.",
  },
  {
    aspect: "code",
    method: "POST",
    path: "/search/query",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A code search over this repository's own index, under a search grant: the one Container call (FORWARD). The segments its manifest names, at most twice SEARCH_MAX_SEGMENTS, the Container reads through its egress, which are its subrequests, not this Worker's.",
    // Nothing is written (the rows suite: read 1, written 0). The egress's mint is crypto alone.
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/zip",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A run attempt's logs as one ZIP, built by the Container (FORWARD): it reads each job's log and uploads the ZIP's parts through EngineEgress, one invocation per request, so the job count never reaches this one.",
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs",
    accepts: [packs],
    subrequests: FORWARD + 1,
    summary:
      "202, then in waitUntil: the job forwarded (FORWARD) and its report sent to githost-pack-jobs (1).",
    rows: { read: 20, written: 6 },
  },
];

/**
 * JobDomain (one per CI job, named by its repository and its id; job-domain.ts): repo's job, whose
 * start goes on after the answer, its cancel, and its end.
 */
const JOB_ROUTES: readonly Route[] = [
  {
    aspect: "job",
    method: "POST",
    path: "/job",
    accepts: [service(["repo"], "runner.job")],
    subrequests: SEND + 1,
    summary:
      "A job from repo, 202: after the answer, its own Container started and the job handed to its runner (SEND). 409 once it's over, 422 when its runner refused it for good. Should the Container end while its runner has the job, the job's end is reported to githost, with why (1).",
  },
  {
    aspect: "job",
    method: "POST",
    path: "/cancel",
    accepts: [service(["repo"], "runner.job")],
    subrequests: 2,
    summary:
      "The job cancelled: its runner told, if it has it (1). Nothing is started for it. An object started again by this call watches its Container again, and should it end, reports the job's end (1).",
  },
  {
    aspect: "job",
    method: "POST",
    path: "/stop",
    accepts: [service(["repo"], "runner.job")],
    subrequests: 1,
    summary:
      "The job is over: its Container destroyed (1), and never started again.",
  },
];

/** ContainerDomain (container-domain.ts): an agent's Container. */
const CONTAINER_ROUTES: readonly Route[] = [
  {
    aspect: "container",
    method: "POST",
    path: "/boot",
    accepts: [service(["repo"], "container.boot")],
    subrequests: 6,
    summary:
      "Have an agent's Container up: the last one's end told to githost if it wasn't (1), whether the agent may call Claude (1), and the start's control calls (4). Its alarm makes 2 at most: whether there's still work, or an end told, and the Container's signal or end.",
  },
  {
    aspect: "container",
    method: "POST",
    path: "/forget",
    accepts: [service(["repo"], "container.forget")],
    subrequests: 0,
    summary:
      "A retired agent's Container ended for good and its saved folder deleted, by the alarm: each makes 2 at most, one R2 list and one delete of up to 1,000 objects, or the Container's end.",
  },
  {
    aspect: "container",
    method: "GET",
    path: "/machine/:op",
    accepts: [service(["repo"], "container.machine")],
    subrequests: 1,
    summary:
      "A person in an agent's machine (machine-door.ts), repo having decided they may: one call to githostd's door in the Container. A shell is one WebSocket relayed for as long as it's open, whatever is typed.",
  },
  {
    aspect: "container",
    method: "PUT",
    path: "/machine/file",
    accepts: [service(["repo"], "container.machine")],
    subrequests: 1,
    summary:
      "A file put into an agent's machine: its body streamed to githostd's door in one call.",
  },
  {
    aspect: "container",
    method: "POST",
    path: "/machine/down",
    accepts: [service(["repo"], "container.machine")],
    subrequests: 1,
    summary:
      "A person's codespace stop (program#394), for an asleep agent's machine woken for a visit: githost's view of its runner (GET /api/runner, 1), then githostd asked to save and exit as an idle container is (a signal). 409 agent-working when a job is open or a session isn't asleep; a session started after is cut and woken. {stopping}: false when it isn't up.",
  },
];

/** ContainerEgress (agent-egress.ts): an agent's Container's calls to gateway.internal. */
const CONTAINER_EGRESS_PATHS: readonly (readonly [
  Method,
  string,
  number,
  string,
])[] = [
  ["GET", "/api/runner", 1, "The runner's view, as this Container's runner."],
  ["POST", "/api/runner/*", 1, "githostd's jobs, reports and session tokens."],
  ["PUT", "/api/runner/*", 1, "githostd's transcript appends."],
  ["POST", "/claude/*", 2, "May the agent spend (1), then Claude's API (1)."],
  ["GET", "/claude/*", 2, "May the agent spend (1), then Claude's models (1)."],
  ["GET", "/disk/:name", 1, "One R2 call, in the agent's own folder."],
  ["PUT", "/disk/:name", 1, "One R2 call, in the agent's own folder."],
  ["DELETE", "/disk/:name", 1, "One R2 call, in the agent's own folder."],
  // login.internal, the owner's sign-in under Remote Control (agent-login.ts): one call to githost each.
  [
    "GET",
    "/claude-login",
    1,
    "The owner's sign-in, once per container start, and its lease (1).",
  ],
  [
    "PUT",
    "/claude-login",
    1,
    "A refreshed sign-in from the lease's holder (1).",
  ],
  ["POST", "/claude-login/lease", 1, "The holder, still there (1)."],
  ["DELETE", "/claude-login/lease", 1, "The holder lets the lease go (1)."],
];
const CONTAINER_EGRESS_ROUTES: readonly Route[] = CONTAINER_EGRESS_PATHS.map(
  ([method, path, subrequests, summary]): Route => ({
    aspect: "container-egress",
    method,
    path,
    // Only the Container it's bound to reaches it, and whose that is comes from its props.
    accepts: [],
    subrequests,
    summary,
  }),
);

/** EngineEgress: the Container's calls out, each its own invocation and one R2 call. */
/**
 * Its paths, `/internal/<space>/<key>[/uploads…]`: a key has slashes of its own (`r1/<id>.pack`), and
 * every request makes one R2 call whatever its path, so one route per method holds them all. A
 * multipart upload's start and completion (POST) and its abort (DELETE) also tell the repository's
 * EngineDomain, which owns the upload until it ends (uploads.ts): one call more.
 */
const EGRESS_PATHS: readonly (readonly [Method, string])[] = [
  ["GET", "/internal/*"],
  ["PUT", "/internal/*"],
  ["POST", "/internal/*"],
  ["DELETE", "/internal/*"],
];
const EGRESS_ROUTES: readonly Route[] = EGRESS_PATHS.map(
  ([method, path]): Route => ({
    aspect: "egress",
    method,
    path,
    // The Container's egress token, minted by EngineDomain for the call it serves (egress-auth.ts):
    // no platform caller reaches it.
    accepts: [],
    subrequests: method === "POST" || method === "DELETE" ? 2 : 1,
    summary:
      method === "POST" || method === "DELETE"
        ? "One R2 call, under the call's egress token, and for a multipart upload's start, completion or abort, one to its owner, EngineDomain."
        : "One R2 call, under the call's egress token.",
  }),
);

/** JobEgress (runner-egress.ts): a job's Container's calls to githost: each is sent to the public origin (1), and JobDomain is told of those about the job itself that were accepted (1). */
const RUNNER_EGRESS_PATHS: readonly (readonly [Method, string])[] = [
  ["POST", "/api/runner/ci/jobs/:repoId/:jobId"],
  ["GET", "/api/runner/ci/jobs/:repoId/:jobId/*"],
  ["POST", "/api/runner/ci/jobs/:repoId/:jobId/*"],
  ["PUT", "/api/runner/ci/jobs/:repoId/:jobId/*"],
  ["POST", "/:owner/:repo/git-upload-pack"],
];
const RUNNER_EGRESS_ROUTES: readonly Route[] = RUNNER_EGRESS_PATHS.map(
  ([method, path]): Route => ({
    aspect: "runner-egress",
    method,
    path,
    // Decided where it's sent: only the job's own address passes here, under a bearer JobEgress makes,
    // and a checkout, under the token the job was given.
    accepts: [],
    subrequests: 2,
    summary:
      "Passed on to the public origin: the job's own reports, and its checkout. JobDomain is told, so a working job isn't taken for idle.",
  }),
);

/** EngineReader (engine-reader.ts): a reader's two routes. */
const READER_ROUTES: readonly Route[] = [
  {
    aspect: "reader",
    method: "POST",
    path: "/upload-pack",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "Admitted by its estimated memory, then forwarded to the reader's Container (FORWARD); a 503 reader-busy before the client's request is read when there's no room.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "reader",
    method: "POST",
    path: "/flight/follow",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A flight's events from a part on, under a follow grant (or the fetch's own): forwarded to the reader's Container (FORWARD). Only part numbers pass, never a pack's bytes.",
  },
];

const ENGINE_ROUTES: readonly Route[] = [
  ...SERVICE_ROUTES,
  ...DOMAIN_ROUTES,
  ...JOB_ROUTES,
  ...CONTAINER_ROUTES,
  ...CONTAINER_EGRESS_ROUTES,
  ...EGRESS_ROUTES,
  ...RUNNER_EGRESS_ROUTES,
];

/** The engine's `limits.subrequests`: its worst route. */
function engineMaxSubrequests(): number {
  // A reader's route is another object's path of the same shape as EngineDomain's: counted here, kept
  // out of ENGINE_ROUTES, whose shapes are one object's.
  return maxSubrequests([...ENGINE_ROUTES, ...READER_ROUTES], []);
}

/**
 * Each Domain class's own rows (route-table's ObjectRows): what every request pays before its route's
 * own `rows`, and an alarm's rows outside its messages. EngineDomain keeps almost nothing in rows (its
 * uploads), so its requests pay none. tests/system/rows.test.ts holds each use to them.
 */
const OBJECT_ROWS: Readonly<Record<string, ObjectRows>> = {
  EngineDomain: {
    request: { read: 0, written: 0 },
    alarm: { read: 20, written: 4 },
  },
};

export {
  DOMAIN_ROUTES,
  EGRESS_ROUTES,
  ENGINE_ROUTES,
  HEALTH_TRIES,
  READER_ROUTES,
  HEALTH_WAITS_MS,
  JOB_ROUTES,
  MAX_CONCAT,
  MAX_CONCAT_GETS,
  OBJECT_ROWS,
  SERVICE_ROUTES,
  engineMaxSubrequests,
};
