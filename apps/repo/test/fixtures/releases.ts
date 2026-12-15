// The releases aspect's contract fixtures. The world (test/releases.test.ts builds it): personRepo
// (`r501`) public and owned by person, its default branch main at MAIN. The fixtures run in order
// over that one world: person publishes v1.0.0 (release 1, its tag made at main) and drafts v1.1.0
// (release 2), which a stranger can't see; then person publishes the draft and deletes release 1.
import type * as Releases from "../../src/releases/releases.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixture.ts";

const personRepo = {
  class: "RepoDomain",
  name: "r" + String(REPOS.personRepo),
};

/** main's tip in the world. */
const MAIN = "a".repeat(40);

const AT = 1_765_000_000_000;

const person = { accountId: ACCOUNTS.person, ownerId: null };

const one: Releases.Val = {
  repoId: REPOS.personRepo,
  releaseId: 1,
  tag: "v1.0.0",
  target: "main",
  name: "One",
  body: "The first.",
  draft: false,
  prerelease: false,
  version: "1",
  author: person,
  assets: [],
  createdAt: AT,
  publishedAt: AT,
};

const draft: Releases.Val = {
  ...one,
  releaseId: 2,
  tag: "v1.1.0",
  name: null,
  body: null,
  draft: true,
  publishedAt: null,
};

/** The fields a release's answer is compared on exactly; times and versions are the Domain's. */
const RELEASE_MATCH = [
  "repoId",
  "releaseId",
  "tag",
  "target",
  "name",
  "body",
  "draft",
  "prerelease",
  "author",
  "assets",
];

const RELEASES_FIXTURES = {
  aStrangerCantCreateARelease: {
    name: "a stranger can read a public repository but not release from it",
    method: "POST",
    route: "/releases",
    path: "/releases",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: { tag: "v0.0.1" },
    status: 403,
    answer: {
      type: "forbidden",
      message:
        "pushing to this repository needs the write role (you have read)",
    },
    match: ["type"],
  } satisfies Fixture<Releases.Create, Releases.Val>,
  theOwnerPublishesARelease: {
    name: "the owner publishes v1.0.0 from main: its tag is made at main's tip",
    method: "POST",
    route: "/releases",
    path: "/releases",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: { tag: "v1.0.0", name: "One", body: "The first." },
    status: 201,
    answer: one,
    match: RELEASE_MATCH,
  } satisfies Fixture<Releases.Create, Releases.Val>,
  theOwnerDraftsARelease: {
    name: "the owner drafts v1.1.0: no tag yet",
    method: "POST",
    route: "/releases",
    path: "/releases",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: { tag: "v1.1.0", draft: true },
    status: 201,
    answer: draft,
    match: RELEASE_MATCH,
  } satisfies Fixture<Releases.Create, Releases.Val>,
  aTagWithAReleaseIsRefused: {
    name: "a second release of v1.0.0 is refused",
    method: "POST",
    route: "/releases",
    path: "/releases",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: { tag: "v1.0.0" },
    status: 422,
    answer: { type: "validation", message: "already_exists" },
    match: ["type", "message"],
  } satisfies Fixture<Releases.Create, Releases.Val>,
  aTargetThatIsntABranchIsRefused: {
    name: "a release from a target that isn't a branch or a branch's tip is refused",
    method: "POST",
    route: "/releases",
    path: "/releases",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    // No branch's tip (the replay's main is MAIN and its dev "b"…).
    body: { tag: "v2.0.0", target: "c".repeat(40) },
    status: 422,
    answer: {
      type: "validation",
      message: "target_commitish must be a branch or a branch's tip",
    },
    match: ["type", "message"],
  } satisfies Fixture<Releases.Create, Releases.Val>,
  aStrangerCantSeeADraft: {
    name: "a stranger can't see a draft: not-found",
    method: "GET",
    route: "/releases/:releaseId(\\d+)",
    path: "/releases/2",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 404,
    answer: { type: "not-found", message: "Release not found" },
    match: ["type"],
  } satisfies Fixture<null, Releases.Val>,
  aStrangerReadsTheLatest: {
    name: "a stranger reads the latest release: v1.0.0, never the draft",
    method: "GET",
    route: "/releases/latest",
    path: "/releases/latest",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 200,
    answer: one,
    match: RELEASE_MATCH,
  } satisfies Fixture<null, Releases.Val>,
  aStrangerReadsAReleaseByTag: {
    name: "a stranger reads v1.0.0's release by its tag",
    method: "GET",
    route: "/releases/tags/:tag",
    path: "/releases/tags/v1.0.0",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 200,
    answer: one,
    match: RELEASE_MATCH,
  } satisfies Fixture<null, Releases.Val>,
  aStrangerListsWithoutTheDraft: {
    name: "a stranger's page has no draft",
    method: "GET",
    route: "/releases",
    path: "/releases?limit=10",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 200,
    answer: { items: [one], next: null },
    match: ["next"],
  } satisfies Fixture<null, { items: Releases.Val[]; next: string | null }>,
  theOwnerPublishesTheDraft: {
    name: "the owner publishes the draft: its tag is made",
    method: "PATCH",
    route: "/releases/:releaseId(\\d+)",
    path: "/releases/2",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: { draft: false },
    status: 200,
    answer: { ...draft, draft: false, version: "2", publishedAt: AT },
    match: RELEASE_MATCH,
  } satisfies Fixture<Releases.Patch, Releases.Val>,
  theOwnerDeletesARelease: {
    name: "the owner deletes v1.0.0's release; its tag stays",
    method: "DELETE",
    route: "/releases/:releaseId(\\d+)",
    path: "/releases/1",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<null, null>,
  aMissingAssetIsNotFound: {
    name: "an asset that doesn't exist is not-found",
    method: "GET",
    route: "/releases/assets/:assetId(\\d+)",
    path: "/releases/assets/99",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 404,
    answer: { type: "not-found", message: "Asset not found" },
    match: ["type", "message"],
  } satisfies Fixture<null, Releases.AssetVal>,
};

export { MAIN, RELEASES_FIXTURES };
