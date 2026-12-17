// The merged reads' contract fixtures (service scope: no object). The world: member reads with
// person's public kiosk in their sources' reach through org, whose private repository they read.

import type * as Reads from "../../src/reads/reads.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixture.ts";

const front = {
  kind: "service",
  iss: "web",
  purpose: "reads",
  for: "member",
} as const;

const READS_FIXTURES = {
  webReadsAMembersRepositories: {
    name: "web reads a member's repositories, merged with the org's",
    method: "GET",
    route: "/reads/repos",
    path: "/reads/repos?limit=30",
    object: null,
    caller: front,
    body: null,
    status: 200,
    answer: {
      repos: [
        {
          repoId: REPOS.orgRepo,
          name: "ledger",
          ownerId: ACCOUNTS.org,
          ownerLogin: "kiosk-co",
          visibility: "private",
          createdAt: 0,
          description: null,
          defaultBranch: null,
          parentId: null,
          updatedAt: 0,
          pushedAt: null,
          lastPush: null,
          refs: 0,
          openPulls: 0,
          archived: false,
          role: "read",
        },
      ],
      cursor: null,
    },
    match: ["repos", "cursor"],
  } satisfies Fixture<null, Reads.ReposAnswer>,
  webAsksWhoCanBeAssigned: {
    name: "web asks who the org's repository can be assigned to, by login",
    method: "GET",
    route: "/reads/assignable",
    path: "/reads/assignable?owner=kiosk-co&name=ledger&q=&limit=30",
    object: null,
    caller: front,
    body: null,
    status: 200,
    answer: {
      assignees: [
        { id: ACCOUNTS.member, login: "lisa", type: "User" },
        { id: ACCOUNTS.person, login: "mona", type: "User" },
      ],
      more: false,
    },
    match: ["assignees", "more"],
  } satisfies Fixture<null, Reads.AssignableAnswer>,
  webSearchesAMembersRepositories: {
    name: "web searches a member's repositories, merged with the org's, in the search's order",
    method: "GET",
    route: "/reads/search",
    path: "/reads/search?q=edg&limit=30",
    object: null,
    caller: front,
    body: null,
    status: 200,
    answer: {
      repos: [
        {
          repoId: REPOS.orgRepo,
          name: "ledger",
          ownerId: ACCOUNTS.org,
          ownerLogin: "kiosk-co",
          visibility: "private",
          createdAt: 0,
          description: null,
          defaultBranch: null,
          parentId: null,
          updatedAt: 0,
          pushedAt: null,
          lastPush: null,
          refs: 0,
          openPulls: 0,
          archived: false,
          role: "read",
        },
      ],
      cursor: null,
    },
    match: ["repos", "cursor"],
  } satisfies Fixture<null, Reads.SearchAnswer>,
  aCursorOutsideTheWindow: {
    name: "an events cursor outside the window is gone",
    method: "GET",
    route: "/reads/events",
    path: "/reads/events?cursor=c0&limit=30",
    object: null,
    caller: front,
    body: null,
    status: 410,
    answer: {
      type: "cursor-gone",
      message: "That cursor is outside the window. Start again.",
    },
    match: ["type"],
  } satisfies Fixture<null, Reads.EventsAnswer>,
  theRootAsksItsChildForPages: {
    name: "the root asks its child for one page from each source",
    method: "POST",
    route: "/reads/sources",
    path: "/reads/sources",
    object: null,
    caller: { kind: "service", iss: "repo", purpose: "sources", for: "member" },
    body: {
      mode: "page",
      kind: "repos",
      limit: 30,
      filter: null,
      state: null,
      q: null,
      reviewKind: null,
      repoId: null,
      actorId: null,
      narrow: null,
      sources: [
        { tenantId: ACCOUNTS.org, sig: null, epoch: 0, cursor: null },
        { tenantId: ACCOUNTS.person, sig: "s1", epoch: 3, cursor: null },
      ],
    },
    status: 200,
    answer: {
      pages: [
        {
          tenantId: ACCOUNTS.org,
          page: { repos: [], cursor: null, sig: "s2", epoch: 4 },
          ranked: { sig: "s2", epoch: 4 },
        },
        {
          tenantId: ACCOUNTS.person,
          page: { repos: [], cursor: null, sig: "s1", epoch: 3 },
          ranked: null,
        },
      ],
    },
    // Signatures are the sources' own hashes: by shape only.
    match: [],
  } satisfies Fixture<Reads.SourcesBody, Reads.SourcesAnswer>,
};

export { READS_FIXTURES };
