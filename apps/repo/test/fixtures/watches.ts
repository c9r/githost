// The watches aspect's contract fixtures. The world is collab.ts's: personRepo (`r501`), public and
// owned by person. Readers may watch, so a stranger's watch is the stranger's own; every fixture
// stands alone in a fresh world (collab-http.test.ts replays each against the Domain).
import type * as Watches from "../../src/watches/watches.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixture.ts";

const personRepo = {
  class: "RepoDomain",
  name: "r" + String(REPOS.personRepo),
};

interface WatchBody {
  readonly ref: string | null;
  readonly paths: readonly string[];
}

interface OnceBody {
  readonly thing: Watches.Thing;
  readonly why: string;
}

const WATCHES_FIXTURES = {
  aReaderWatchesAgentsFiles: {
    name: "a reader watches every AGENTS.md on the default branch",
    method: "PUT",
    route: "/watches/:watchId",
    path: "/watches/agents",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: { ref: null, paths: ["**/AGENTS.md"] },
    status: 201,
    answer: {
      watch: {
        accountId: ACCOUNTS.stranger,
        watchId: "agents",
        ref: null,
        paths: ["**/AGENTS.md"],
        createdAt: 0,
        updatedAt: 0,
      },
      created: true,
    },
    match: ["created"],
  } satisfies Fixture<WatchBody, Watches.PutAnswer>,
  aBadGlobIsRefused: {
    name: "a watch whose glob climbs out of the repository is refused",
    method: "PUT",
    route: "/watches/:watchId",
    path: "/watches/up",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: { ref: "main", paths: ["../secrets"] },
    status: 422,
    answer: { type: "invalid", message: 'not a path glob: "../secrets"' },
    match: ["type", "message"],
  } satisfies Fixture<WatchBody, Watches.PutAnswer>,
  aBadRefIsRefused: {
    name: "a watch on a ref that climbs or carries a space is refused, as main refused it",
    method: "PUT",
    route: "/watches/:watchId",
    path: "/watches/up",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: { ref: "refs/heads/../../x", paths: ["**/AGENTS.md"] },
    status: 422,
    answer: { type: "invalid", message: "ref is a branch name or a full ref" },
    match: ["type", "message"],
  } satisfies Fixture<WatchBody, Watches.PutAnswer>,
  aCallerListsTheirWatches: {
    name: "a caller lists their watches here: none yet",
    method: "GET",
    route: "/watches",
    path: "/watches",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: { watches: [] },
    match: ["watches"],
  } satisfies Fixture<null, Watches.Page>,
  removingNoWatchIsNotFound: {
    name: "removing a watch that isn't there is a 404",
    method: "DELETE",
    route: "/watches/:watchId",
    path: "/watches/none",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 404,
    answer: { type: "not-found", message: "no watch none" },
    match: ["type", "message"],
  } satisfies Fixture<null, null>,
  waitingOnNoSuchRunIsNotFound: {
    name: "waiting on a run that isn't there is a 404",
    method: "PUT",
    route: "/watches/:watchId/once",
    path: "/watches/build/once",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: { thing: "run/999999", why: "then I'll merge" },
    status: 404,
    answer: { type: "not-found", message: "no run 999999" },
    match: ["type", "message"],
  } satisfies Fixture<OnceBody, Watches.OnceAnswer>,
  waitingOnACommitNothingBuildsIsDone: {
    name: "waiting on a commit no build runs for answers so, and keeps no watch",
    method: "PUT",
    route: "/watches/:watchId/once",
    path: "/watches/quiet/once",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: { thing: `commit/${"9".repeat(40)}`, why: "then I'll merge" },
    status: 200,
    answer: {
      done: { what: "no builds run for this commit", how: "pushed", by: null },
    },
    match: ["done"],
  } satisfies Fixture<OnceBody, Watches.OnceAnswer>,
};

export { WATCHES_FIXTURES };
