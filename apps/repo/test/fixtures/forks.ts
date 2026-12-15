// The forks aspect's contract fixtures (forks.md). The list is replayed against the Domain in
// collab.ts's world (collab-http.test.ts), where personRepo has no forks; the create is RepoService's
// and stands for its answer's shape (forks.test.ts drives it end to end).
import type * as Forks from "../../src/forks/forks.ts";
import { REPOS, type Fixture } from "./fixture.ts";

const personRepo = {
  class: "RepoDomain",
  name: "r" + String(REPOS.personRepo),
};

const FORKS_FIXTURES = {
  aReaderListsTheForksOfARepositoryWithNone: {
    name: "a reader lists the forks of a repository nobody has forked",
    method: "GET",
    route: "/forks",
    path: "/forks?per_page=30",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 200,
    answer: { forks: [], next: null },
    match: ["forks", "next"],
  } satisfies Fixture<null, Forks.List>,
} as const;

const FORKS_SERVICE_FIXTURES = {
  aPersonForksARepository: {
    name: "a person forks a public repository into their own account",
    method: "POST",
    route: "/forks",
    path: "/forks",
    object: null,
    caller: {
      kind: "service",
      iss: "api",
      purpose: "create",
      for: null,
      on: "stranger",
    },
    body: {
      parent: { id: REPOS.personRepo },
      owner: { id: 102 },
      name: "geo",
    },
    status: 202,
    answer: {
      repoId: 9001,
      name: "geo",
      owner: { id: 102 },
      parentId: REPOS.personRepo,
      networkId: REPOS.personRepo,
    },
    match: ["name", "owner", "parentId", "networkId"],
  } satisfies Fixture<Forks.CreateBody, Forks.Created>,
} as const;

export { FORKS_FIXTURES, FORKS_SERVICE_FIXTURES };
