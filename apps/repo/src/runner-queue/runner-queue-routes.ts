// Every route the RunnerQueue Domain serves (program design/runner-queue.md, "Routes"). Paths are
// within the object, `r<runnerId>`. "Principal" is the runner row's owner (a person, or a member
// acting for the org on the row), checked against the row. "Runner" is the runner seal auth's
// runner verify mints, meeting the notebook's five conditions. The fetch path makes no outside
// call: moves go to the outbox, and only the alarm's drain sends them.

//
// A principal is a person, never an agent (404), as at auth's runner routes: a runner runs its
// owner's agents' sessions, so no agent registers, sizes, revokes or enqueues on one. A route a
// principal calls counts one read: an org's owners at its Tenant, when the row is an org's.
import {
  principal,
  runner,
  service,
  type Route,
} from "@githost/lib/route-table";

const RUNNER_QUEUE_ROUTES: readonly Route[] = [
  {
    aspect: "runner-queue",
    method: "POST",
    path: "/",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Construct, when the owner registers the runner. 201, or 409 once constructed.",
  },
  {
    aspect: "runner-queue",
    method: "GET",
    path: "/",
    accepts: [principal, runner],
    subrequests: 1,
    summary: "The runner's view: the row, live sessions, folders, newest jobs.",
  },
  {
    aspect: "runner-queue",
    method: "POST",
    path: "/revoke",
    accepts: [principal, runner, service(["auth"], "runner-removed")],
    subrequests: 1,
    summary:
      "Revoke: the runner takes nothing more, and its socket is closed. The owner's; the runner's own as it removes itself (githostd's `leave`, its seal naming this runner and its owner); or auth's `runner-removed` seal acting for the owner on the row, which auth's actor queue sends after the runner's row is revoked there, until it lands. Idempotent.",
  },
  {
    aspect: "runner-queue",
    method: "PUT",
    path: "/capacity",
    accepts: [principal],
    subrequests: 1,
    summary: "Set capacity (1 to MAX_CAPACITY).",
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs",
    accepts: [
      principal,
      service(["repo"], "dispatch"),
      service(["auth"], "session"),
      service(["auth"], "wake"),
      service(["auth"], "machine"),
    ],
    subrequests: 1,
    summary:
      "Enqueue a job (dispatch, session start, wake, fresh, stop, retire): auth's session or wake seal (mayRun was checked there), repo's dispatch, or the row's person owner. Sends 'ready' on the channel.",
    rows: { read: 30, written: 10 },
  },
  {
    aspect: "machine",
    method: "GET",
    path: "/machine/:op",
    accepts: [service(["auth"], "machine")],
    subrequests: 1,
    summary:
      "A person in a container runner's agent's machine (program#394), auth having decided they may: carried to its ContainerDomain (1). A shell is a WebSocket passed through as it comes.",
  },
  {
    aspect: "machine",
    method: "PUT",
    path: "/machine/file",
    accepts: [service(["auth"], "machine")],
    subrequests: 1,
    summary:
      "A file put into a container runner's agent's machine: its body streamed to its ContainerDomain (1).",
  },
  {
    aspect: "machine",
    method: "POST",
    path: "/machine/down",
    accepts: [service(["auth"], "machine")],
    subrequests: 1,
    summary:
      "A person's codespace stop for a container runner's asleep agent (program#394), auth having decided they may: its ContainerDomain asks githostd to save and exit (1).",
    // No SQL of its own: the runner is the object's entity, held in memory (a cold object reads its row).
    rows: { read: 2, written: 0 },
  },
  {
    aspect: "channel",
    method: "GET",
    path: "/channel",
    accepts: [runner],
    subrequests: 0,
    summary:
      "The runner's take channel: a Hibernatable WebSocket upgrade. Reconnecting sends what's ready.",
  },
  {
    aspect: "link",
    method: "GET",
    path: "/socket",
    accepts: [runner],
    subrequests: 0,
    summary:
      "A self-hosted runner's own socket (MECHANISMS.md §8): a Hibernatable WebSocket its jobs are pushed down, held while it's connected; open is online, and its close or silence past the watch is how a silent death is seen. Connecting writes nothing but a lease per job handed. 409 for a container.",
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs/take",
    accepts: [runner],
    subrequests: 0,
    summary:
      "Take the next job, leased, or null. No wait; lapsed leases are read here.",
    rows: { read: 20, written: 8 },
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs/:jobId/ack",
    accepts: [runner],
    subrequests: 0,
    summary:
      "Finish a job with its result. 404 unless the job is this runner's.",
  },
  {
    aspect: "sessions",
    method: "PUT",
    path: "/sessions/:sessionId/state",
    accepts: [runner],
    subrequests: 0,
    summary: "A session went to sleep or is running again.",
    rows: { read: 20, written: 14 },
  },
  {
    aspect: "sessions",
    method: "GET",
    path: "/sessions/:sessionId/agent",
    accepts: [runner],
    subrequests: 0,
    summary: "The agent whose session it is (ended ones too, while kept).",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "sessions",
    method: "POST",
    path: "/report",
    accepts: [runner],
    subrequests: 2,
    summary:
      "The runner's reconcile: what it holds. 413 past the report caps. A container's renews its place among its owner's agents running at once when it nears its end (the Tenant's places, 1), and a container's free disk dropping past a mark tells its agent and whoever made it (githost-session-moved, 1).",
    rows: { read: 40, written: 21 },
  },
  {
    aspect: "sessions",
    method: "POST",
    path: "/ran",
    accepts: [runner],
    subrequests: 1,
    summary:
      "A running container's minutes so far (`ran`: its start, and the stretch from to to), charged to its owner's (the Tenant's usage/ci/charge, 1), once by the stretch. The engine's alone.",
  },
  {
    aspect: "sessions",
    method: "POST",
    path: "/ended",
    accepts: [runner],
    subrequests: 2,
    summary:
      "The container is gone: its sessions are asleep, and with `cut` one that was running is woken. With `ran`, its minutes are charged to its owner's (the Tenant's usage/ci/charge, 1), once by its stretch, before anything else; then its place among its owner's agents running at once goes back (the Tenant's places, 1). The engine's alone: api passes on no container's or computer's own call to it.",
  },
];

export { RUNNER_QUEUE_ROUTES };
