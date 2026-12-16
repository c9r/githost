// auth's session routes at an agent's Account, as the fakes answer them (src/rest/sessions-ops.ts):
// one live session, SESSION, asleep, started by mona (101).
import type { Answer, Sent } from "./fakes.ts";

const SESSION = "0123456789abcdef0123";

const VIEW = {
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
  goalSetAt: 1000,
  goalSetBy: 101,
  goalVersion: 0,
  endedBy: null,
  wokenBy: null,
  wokenAt: null,
  kept: null,
  guide: null,
};

const DETAIL = {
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
        cacheCreation: 4,
        cacheRead: 5,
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
      body: { sessions: [DETAIL], next: 1000, prunedBefore: null },
    };
  if (path === "/session" && s.method === "POST")
    return {
      status: 200,
      body: { ...VIEW, id: "f".repeat(20), state: "starting" },
    };
  if (path === "/session/goal" || path === "/session/role")
    return { status: 200, body: { ...VIEW, goalVersion: 1 } };
  if (path === "/session" && s.method === "DELETE")
    return { status: 204, body: null };
  if (path === "/session/wake") return { status: 204, body: null };
  if (path === "/transcripts/" + SESSION)
    return {
      status: 200,
      body: { from: 0, text: '{"type":"user"}\n', next: 16, final: false },
    };
  if (path === "/session/usage")
    return { status: 200, body: { reports: 1, budget: null } };
  return undefined;
}

export { DETAIL, SESSION, VIEW, sessionAccount };
