// The commits aspect's contract fixtures for POST /commits. The world is collab.ts's: personRepo
// (`r501`) public and owned by person, where agent writes. These are the refusals a caller has to
// decode, each decided before the engine is asked anything; a commit that lands needs the engine,
// which commits.test.ts fakes.
import type * as Commits from "../../src/commits/commits.ts";
import { REPOS, type Fixture } from "./fixture.ts";

const personRepo = {
  class: "RepoDomain",
  name: "r" + String(REPOS.personRepo),
};

/** POST /commits's body as it travels: commits-client.ts's encoding of a CommitFiles. */
interface CommitsBody {
  readonly branch: string;
  readonly expect?: string | null | undefined;
  readonly from?: string | undefined;
  readonly message?: string | undefined;
  readonly edits: readonly {
    readonly path: string;
    readonly content?: string | undefined;
    readonly contentBase64?: string | undefined;
    readonly delete?: true | undefined;
    readonly base?: string | null | undefined;
    readonly mode?: number | undefined;
  }[];
}

const COMMITS_FIXTURES = {
  aStrangerCantCommit: {
    name: "a stranger can read a public repository but not commit to it, and is told why",
    method: "POST",
    route: "/commits",
    path: "/commits",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: {
      branch: "main",
      edits: [{ path: "README.md", content: "hello\n", base: null }],
    },
    status: 403,
    answer: {
      type: "forbidden",
      message:
        "pushing to this repository needs the write role (you have read) (open a pull request or ask an admin for write access)",
    },
    match: ["type"],
  } satisfies Fixture<CommitsBody, Commits.Committed>,
  aCommitWithNoEditsIsRefused: {
    name: "a commit with no edits is refused",
    method: "POST",
    route: "/commits",
    path: "/commits",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: { branch: "main", edits: [] },
    status: 422,
    answer: { type: "validation", message: "edits: none given" },
    match: ["type", "message"],
  } satisfies Fixture<CommitsBody, Commits.Committed>,
  aCommitToAMissingBranchIsRefused: {
    name: "a commit that expects a tip on a branch that doesn't exist is told to start it with from",
    method: "POST",
    route: "/commits",
    path: "/commits",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: {
      branch: "nowhere",
      expect: "a".repeat(40),
      edits: [{ path: "README.md", content: "hello\n" }],
    },
    status: 404,
    answer: {
      type: "not-found",
      message:
        "no branch nowhere: start it with from (a branch or commit to start at)",
    },
    match: ["type", "message"],
  } satisfies Fixture<CommitsBody, Commits.Committed>,
};

export type { CommitsBody };
export { COMMITS_FIXTURES };
