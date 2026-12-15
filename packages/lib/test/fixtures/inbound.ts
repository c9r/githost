// The inbound queues' contract fixtures: messages repo's producers send, and which auth's consumers
// accept. repo's producer tests check what they send against the same validators. Copied from
// apps/auth/test/fixtures/inbound.ts, with its accounts' ids inline.

import * as Inbound from "../../src/inbound.ts";

/** The accounts the messages name: auth's fixture accounts' ids. */
const ACCOUNTS = {
  /** A person. */
  person: 101,
  /** Another person: a teammate, in a wake's writers. */
  stranger: 102,
  /** An agent `person` owns. */
  agent: 2 ** 40 + 1,
} as const;

/** A message and whether the consumer accepts it. */
interface InboundFixture {
  readonly name: string;
  readonly queue:
    | typeof Inbound.WAKE_QUEUE
    | typeof Inbound.SESSION_MOVED_QUEUE;
  readonly message: unknown;
  readonly accepted: boolean;
}

const wake: Inbound.WakeMessage = {
  kind: "wake",
  agentId: ACCOUNTS.agent,
  authors: [ACCOUNTS.person],
  reasons: ["message"],
  at: 1_000,
};

const took: Inbound.TookMessage = {
  kind: "took",
  agentId: ACCOUNTS.agent,
  at: 2_000,
};

const moved: Inbound.SessionMovedMessage = {
  kind: "session/moved",
  agentId: ACCOUNTS.agent,
  session: "s1",
  runner: "0123456789abcdef",
  seq: 3,
  state: "asleep",
  why: null,
  nativeId: null,
  workdir: null,
  kept: null,
};

const INBOUND_FIXTURES: readonly InboundFixture[] = [
  { name: "a wake", queue: Inbound.WAKE_QUEUE, message: wake, accepted: true },
  { name: "a took", queue: Inbound.WAKE_QUEUE, message: took, accepted: true },
  {
    name: "a wake with a teammate among its writers",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, writers: [ACCOUNTS.stranger] },
    accepted: true,
  },
  {
    name: "a wake naming its writers' repository and Tenant",
    queue: Inbound.WAKE_QUEUE,
    message: {
      ...wake,
      writers: [ACCOUNTS.stranger],
      repo: { repoId: 7, tenantId: ACCOUNTS.person },
    },
    accepted: true,
  },
  {
    name: "a wake naming its repository by name is refused: ids only",
    queue: Inbound.WAKE_QUEUE,
    message: {
      ...wake,
      writers: [ACCOUNTS.stranger],
      repo: "mona/hello",
    },
    accepted: false,
  },
  {
    name: "a wake's repository without its Tenant is refused",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, writers: [ACCOUNTS.stranger], repo: { repoId: 7 } },
    accepted: false,
  },
  {
    name: "a wake naming a writer by login is refused: ids only",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, writers: ["hubot"] },
    accepted: false,
  },
  {
    name: "a wake naming an author by login is refused: ids only",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, authors: ["mona"] },
    accepted: false,
  },
  {
    name: "a wake over the author cap is refused",
    queue: Inbound.WAKE_QUEUE,
    message: {
      ...wake,
      authors: Array.from(
        { length: Inbound.WAKE_AUTHORS + 1 },
        (_, i) => i + 1,
      ),
    },
    accepted: false,
  },
  {
    name: "a session's move",
    queue: Inbound.SESSION_MOVED_QUEUE,
    message: moved,
    accepted: true,
  },
  {
    name: "an ended session's kept work",
    queue: Inbound.SESSION_MOVED_QUEUE,
    message: {
      ...moved,
      seq: 4,
      state: "ended",
      why: "done",
      kept: [
        {
          repo: "mona/site",
          ref: "refs/heads/work",
          sha: "a".repeat(40),
          result: null,
          notes: [],
        },
        {
          repo: "mona/docs",
          ref: null,
          sha: null,
          result: "nothing",
          notes: ["no changes"],
        },
      ],
    },
    accepted: true,
  },
  {
    name: "a move without its seq is refused: order can't be kept without it",
    queue: Inbound.SESSION_MOVED_QUEUE,
    message: { ...moved, seq: 0 },
    accepted: false,
  },
];

export type { InboundFixture };
export { INBOUND_FIXTURES };
