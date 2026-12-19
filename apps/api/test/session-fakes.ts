// auth's session routes at an agent's Account, as the fakes answer them (src/rest/sessions-ops.ts):
// one live session, SESSION, asleep, started by mona (101).
import type * as Session from "@githost/auth/session";
import type { Answer, Sent } from "./fakes.ts";

const SESSION = "0123456789abcdef0123";

const VIEW: Session.View = {
  id: SESSION,
  runner: "0123456789abcdef",
  runnerOwnerId: 101,
  harness: "claude-code",
  state: "asleep",
  since: 2000,
  startedAt: 1000,
  startedBy: 101,
  goal: { repo: "acceptance/pin", number: 3 },
  message: "go",
  renews: null,
  resumes: null,
  resumed: null,
  freshWhy: null,
  nativeId: "n-1",
  workdir: "/w",
  endedAt: null,
  endedWhy: null,
  unheardAt: null,
  wakeRefused: null,
  waitsUntil: null,
  remoteControl: false,
  remoteControlUrl: null,
  model: null,
  effort: null,
  modelFrom: null,
  effortFrom: null,
  ran: null,
  failed: null,
  goalSetAt: 1000,
  goalSetBy: 101,
  goalVersion: 0,
  endedBy: null,
  cause: null,
  wokenBy: null,
  wokenAt: null,
  wokenFrom: null,
  kept: null,
  guide: null,
};

const DETAIL: Session.Detail = {
  ...VIEW,
  usage: {
    activity: "idle",
    activitySince: 3000,
    activityAt: 3000,
    models: [
      {
        model: "m",
        uncached: 6,
        cached: 5,
        output: 3,
      },
    ],
  },
  renewedBy: null,
};

/** auth's session routes, each answered as for SESSION. */
function sessionAccount(s: Sent): Answer | undefined {
  const path = s.path.split("?")[0];
  if (path === "/session" && s.method === "GET")
    return { status: 200, body: VIEW };
  if (path === "/session/list")
    return {
      status: 200,
      body: {
        sessions: [DETAIL],
        next: 1000,
        chosen: { model: null, effort: null },
        prunedBefore: null,
      } satisfies Session.List,
    };
  // A start recorded, its guide and job still to do (202); asked again with message "again", the
  // session it started (200).
  if (path === "/session" && s.method === "POST") {
    const again =
      typeof s.body === "object" &&
      s.body !== null &&
      "message" in s.body &&
      s.body.message === "same";
    return {
      status: again ? 200 : 202,
      body: {
        ...VIEW,
        id: "f".repeat(20),
        state: "starting",
        pending: again ? [] : ["runner"],
        again,
      } satisfies Session.Started,
    };
  }
  if (path === "/session/goal")
    return {
      status: 200,
      body: { ...VIEW, goalVersion: 1 } satisfies Session.View,
    };
  if (path === "/session/model")
    return { status: 200, body: { model: null, effort: "high" } };
  if (path === "/session/role")
    return {
      status: 202,
      body: {
        ...VIEW,
        pending: ["guide"],
        again: false,
      } satisfies Session.Started,
    };
  if (path === "/session" && s.method === "DELETE")
    return { status: 204, body: null };
  if (path === "/session/wake") return { status: 204, body: null };
  if (path === "/transcripts/" + SESSION + "/whole")
    return {
      status: 200,
      body: null,
      text: '{"type":"user"}\n{"type":"assistant"}\n',
      headers: {
        "x-githost-transcript-from": "0",
        "x-githost-transcript-to": "37",
        "x-githost-transcript-complete": "true",
      },
    };
  if (path === "/transcripts/" + SESSION)
    return {
      status: 200,
      body: {
        from: 0,
        text: '{"type":"user"}\n',
        next: 16,
        final: false,
      } satisfies Session.TranscriptPage,
    };
  if (path === "/browser/code")
    return {
      status: 201,
      body: {
        code: "ghb_" + "c".repeat(43) + ".1.1099511628801",
        expiresAt: Date.UTC(2026, 11, 16, 22, 1),
      },
    };
  // One session by id: SESSION's detail, and auth's 404 for any other.
  if (path === "/session/" + SESSION && s.method === "GET")
    return { status: 200, body: DETAIL };
  if (
    path !== undefined &&
    /^\/session\/[0-9a-f]{20}$/.test(path) &&
    s.method === "GET"
  )
    return {
      status: 404,
      body: { type: "no-session", message: "No such session" },
    };
  if (path === "/session/usage")
    return {
      status: 200,
      body: {
        budget: {
          budget: 5_000_000,
          spent: 1_000_000,
          allotted: 0,
          unpriced: [],
          exhaustedAt: null,
        },
        lowered: null,
      } satisfies Session.UsageRecorded,
    };
  return undefined;
}

export { DETAIL, SESSION, VIEW, sessionAccount };
