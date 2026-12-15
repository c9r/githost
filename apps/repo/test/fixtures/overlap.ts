// The overlap aspect's contract fixtures. The world is collab.ts's: personRepo (`r501`), public and
// owned by person; every fixture stands alone in a fresh world (collab-http.test.ts replays each
// against the Domain), so the index is empty and the answers are the empty ones.
import type * as Overlap from "../../src/overlap/overlap.ts";
import { REPOS, type Fixture } from "./fixture.ts";

const personRepo = {
  class: "RepoDomain",
  name: "r" + String(REPOS.personRepo),
};

const OVERLAP_FIXTURES = {
  aReaderAsksWhoElseChangesAPath: {
    name: "a reader asks who else is changing a path: nobody yet",
    method: "GET",
    route: "/overlaps",
    path: "/overlaps?path=src%2Fgeo.ts",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 200,
    answer: { hits: [], more: false },
    match: ["hits", "more"],
  } satisfies Fixture<null, Overlap.Page>,
  anAgentAsksAboutItsBranch: {
    name: "an agent asks what other work shares its branch's paths",
    method: "GET",
    route: "/overlaps",
    path: "/overlaps?ref=feature",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: null,
    status: 200,
    answer: { hits: [], more: false },
    match: ["hits", "more"],
  } satisfies Fixture<null, Overlap.Page>,
  thePullPageAsksForItsGroups: {
    name: "the pull page asks what else is changing its files",
    method: "GET",
    route: "/overlaps",
    path: "/overlaps?pull=1",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: { groups: [], more: false },
    match: ["groups", "more"],
  } satisfies Fixture<null, Overlap.Groups>,
  twoQuestionsAtOnceAreRefused: {
    name: "asking by ref and by pull at once is refused",
    method: "GET",
    route: "/overlaps",
    path: "/overlaps?ref=feature&pull=1",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 400,
    answer: {
      type: "contract",
      message: "give exactly one of ref (with an optional path), path, pull",
    },
    match: ["type", "message"],
  } satisfies Fixture<null, null>,
};

export { OVERLAP_FIXTURES };
