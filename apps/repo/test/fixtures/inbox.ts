// The Inbox Domain's contract fixtures: one or more per caller's route (Account and the session
// consumer in auth; the notify-deliver consumer, the decisions feed and watches in repo; the fronts
// with the owner's seal). The world: person's and agent's Inboxes constructed; personRepo is public
// in person's Tenant.

import type * as Inbox from "../../src/inbox/inbox";
import { ACCOUNTS, REPOS, type Fixture } from "./fixture";

const inbox = (as: keyof typeof ACCOUNTS) => ({
  class: "InboxDomain",
  name: "i" + String(ACCOUNTS[as]),
});

const repo: Inbox.RepoRef = {
  repoId: REPOS.personRepo,
  tenantId: ACCOUNTS.person,
  visibility: "public",
  ownerType: "User",
};

const issue: Inbox.Subject = {
  type: "Issue",
  number: 7,
  title: "Kiosk drops the first frame",
  url: "/repos/501/issues/7",
};

const mention: Inbox.Delivery = {
  event: "e-501-41",
  repo,
  subject: issue,
  reason: "mention",
  involved: null,
  actor: { accountId: ACCOUNTS.stranger, kind: "User", ownerId: null },
  retiredMentionId: null,
  watch: null,
  state: null,
  look: false,
  admin: false,
  at: 1_700_000_000_000,
};

const thread: Inbox.Thread = {
  threadId: 1,
  repo,
  subject: issue,
  reason: "mention",
  unread: true,
  updatedAt: 1_700_000_000_000,
  lastReadAt: null,
  actor: mention.actor,
  retiredMentionId: null,
  watch: null,
  change: {
    by: [ACCOUNTS.stranger],
    items: [{ kind: "mentioned" }],
    text: "mentioned you",
  },
  text: null,
};

const decision: Inbox.DecisionEntry = {
  repoId: REPOS.personRepo,
  path: "decisions/ship-kiosk.md",
  v: 1,
  open: true,
  askedAt: 1_700_000_000_000,
  card: { title: "Ship the kiosk build?" },
};

const INBOX_FIXTURES: readonly (
  | Fixture<null, Inbox.Val>
  | Fixture<Inbox.Ref, Inbox.Val>
  | Fixture<null, null>
  | Fixture<Inbox.Delivery, null>
  | Fixture<Inbox.FeedBody, null>
  | Fixture<null, Inbox.ThreadsAnswer>
  | Fixture<null, Inbox.CountAnswer>
  | Fixture<Inbox.ReadBody, null>
  | Fixture<Inbox.AsleepBody, null>
  | Fixture<Inbox.WatchPut, Inbox.Watch>
  | Fixture<null, Inbox.DecisionsAnswer>
  | Fixture<null, Inbox.InvolvedAnswer>
  | Fixture<null, Inbox.Mute>
  | Fixture<Inbox.DevicePut, Inbox.Device>
)[] = [
  {
    name: "Account constructs a person's Inbox",
    method: "POST",
    route: "/",
    path: "/",
    object: inbox("stranger"),
    caller: { kind: "service", iss: "auth", purpose: "construct", for: null },
    body: { accountId: ACCOUNTS.stranger },
    status: 201,
    answer: { accountId: ACCOUNTS.stranger, createdAt: 0 },
    match: ["accountId"],
  },
  {
    name: "constructing twice is refused",
    method: "POST",
    route: "/",
    path: "/",
    object: inbox("person"),
    caller: { kind: "service", iss: "auth", purpose: "construct", for: null },
    body: { accountId: ACCOUNTS.person },
    status: 409,
    answer: { type: "constructed", message: "This Inbox exists." },
    match: ["type"],
  },
  {
    name: "Account deletes an Inbox",
    method: "DELETE",
    route: "/",
    path: "/",
    object: inbox("agent"),
    caller: { kind: "service", iss: "auth", purpose: "delete", for: null },
    body: null,
    status: 204,
    answer: null,
    match: [],
  },
  {
    name: "the notify-deliver consumer delivers a mention",
    method: "POST",
    route: "/deliver",
    path: "/deliver",
    object: inbox("person"),
    caller: { kind: "service", iss: "repo", purpose: "deliver", for: null },
    body: mention,
    status: 204,
    answer: null,
    match: [],
  },
  {
    name: "Account delivers an account notice",
    method: "POST",
    route: "/deliver",
    path: "/deliver",
    object: inbox("person"),
    caller: { kind: "service", iss: "auth", purpose: "deliver", for: null },
    body: {
      ...mention,
      event: "notice-ci-80-2026-12",
      repo: null,
      subject: {
        type: "AccountNotice",
        title: "80% of this month's CI minutes used",
        url: "/settings/billing",
      },
      reason: "account",
      actor: null,
    },
    status: 204,
    answer: null,
    match: [],
  },
  {
    name: "Repo feeds an open decision",
    method: "POST",
    route: "/feed",
    path: "/feed",
    object: inbox("person"),
    caller: { kind: "service", iss: "repo", purpose: "feed", for: null },
    body: { decisions: [decision] },
    status: 204,
    answer: null,
    match: [],
  },
  {
    name: "the owner lists unread threads",
    method: "GET",
    route: "/threads",
    path: "/threads?limit=50",
    object: inbox("person"),
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: { threads: [thread], next: null },
    match: ["threads", "next"],
  },
  {
    name: "the owner reads the unread count",
    method: "GET",
    route: "/threads/count",
    path: "/threads/count",
    object: inbox("person"),
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: { unread: 1 },
    match: ["unread"],
  },
  {
    name: "the owner marks one repository read",
    method: "POST",
    route: "/threads/read",
    path: "/threads/read",
    object: inbox("person"),
    caller: { kind: "seal", as: "person" },
    body: { lastReadAt: 1_700_000_000_001, repoId: REPOS.personRepo },
    status: 204,
    answer: null,
    match: [],
  },
  {
    name: "the session consumer says the agent is asleep",
    method: "POST",
    route: "/asleep",
    path: "/asleep",
    object: inbox("agent"),
    caller: { kind: "service", iss: "auth", purpose: "asleep", for: null },
    body: { sessionId: "s-1", at: 1_700_000_000_000 },
    status: 204,
    answer: null,
    match: [],
  },
  {
    name: "the agent acks a taken delivery",
    method: "POST",
    route: "/deliveries/:deliveryId/ack",
    path: "/deliveries/d-1/ack",
    object: inbox("agent"),
    caller: { kind: "seal", as: "agent" },
    body: null,
    status: 204,
    answer: null,
    match: [],
  },
  {
    name: "the owner watches a path",
    method: "PUT",
    route: "/watches/:watchId",
    path: "/watches/w-1",
    object: inbox("person"),
    caller: { kind: "seal", as: "person" },
    body: {
      repoId: REPOS.personRepo,
      ref: "refs/heads/main",
      paths: ["src/**"],
    },
    status: 200,
    answer: {
      watchId: "w-1",
      repoId: REPOS.personRepo,
      ref: "refs/heads/main",
      paths: ["src/**"],
      createdAt: 0,
      updatedAt: 0,
      lastRangAt: null,
    },
    match: ["watchId", "repoId", "ref", "paths"],
  },
  {
    name: "the owner reads open decisions",
    method: "GET",
    route: "/decisions",
    path: "/decisions?limit=20",
    object: inbox("person"),
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: { decisions: [decision], total: 1 },
    match: ["total"],
  },
  {
    name: "retire reads the agent's open work",
    method: "GET",
    route: "/open-work",
    path: "/open-work?limit=100",
    object: inbox("agent"),
    caller: { kind: "service", iss: "auth", purpose: "involved", for: null },
    body: null,
    status: 200,
    answer: { items: [], next: null },
    match: ["items", "next"],
  },
  {
    name: "the owner mutes a repository",
    method: "PUT",
    route: "/mutes/:kind/:key",
    path: "/mutes/repo/501",
    object: inbox("person"),
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: { kind: "repo", key: "501", until: null },
    match: ["kind", "key", "until"],
  },
  {
    name: "the owner registers a push device",
    method: "PUT",
    route: "/devices/:deviceId",
    path: "/devices/dev-1",
    object: inbox("person"),
    caller: { kind: "seal", as: "person" },
    body: {
      endpoint: "https://push.example.test/abc",
      keys: { p256dh: "BPk", auth: "aGk" },
      name: "Laptop",
    },
    status: 200,
    answer: {
      deviceId: "dev-1",
      name: "Laptop",
      enabled: true,
      createdAt: 0,
      lastUsedAt: null,
    },
    match: ["deviceId", "name", "enabled"],
  },
];

export { INBOX_FIXTURES };
