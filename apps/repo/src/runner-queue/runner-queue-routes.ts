// Every route the RunnerQueue Domain serves (program design/runner-queue.md, "Routes"). Paths are
// within the object, `r<runnerId>`. "Principal" is the runner row's owner (a person, or a member
// acting for the org on the row), checked against the row. "Runner" is the runner seal auth's
// runner verify mints, meeting the notebook's five conditions. The fetch path makes no outside
// call: moves go to the outbox, and only the alarm's drain sends them.

//
// A route a principal calls may be acting for an agent, so its bound counts one read of the agent's
// grant version at its home Tenant (`GET /reach/grants/:accountId`, system-design.md's claims; 401
// grant-stale on an older seal). A Tenant that is the agent's home reads its own row instead.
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
    accepts: [principal],
    subrequests: 1,
    summary: "Revoke: the runner takes nothing more. Idempotent.",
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
    ],
    subrequests: 1,
    summary:
      "Enqueue a job (dispatch, session start, wake, fresh, stop, retire); the agent's owner is checked against the row. Sends 'ready' on the channel.",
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
    aspect: "jobs",
    method: "POST",
    path: "/jobs/take",
    accepts: [runner],
    subrequests: 0,
    summary:
      "Take the next job, leased, or null. No wait; lapsed leases are read here.",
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
  },
  {
    aspect: "sessions",
    method: "GET",
    path: "/sessions/:sessionId/agent",
    accepts: [runner],
    subrequests: 0,
    summary: "The agent whose session it is (ended ones too, while kept).",
  },
  {
    aspect: "sessions",
    method: "POST",
    path: "/report",
    accepts: [runner],
    subrequests: 0,
    summary: "The runner's reconcile: what it holds. 413 past the report caps.",
  },
];

export { RUNNER_QUEUE_ROUTES };
