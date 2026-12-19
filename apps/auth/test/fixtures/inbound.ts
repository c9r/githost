// The inbound queues' contract fixtures: messages repo's producers send, and which auth's consumers
// accept. repo's producer tests check what they send against the same validators.

import * as Inbound from "@githost/lib/inbound";
import { ACCOUNTS } from "./fixture.ts";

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

const wokeFrom: Inbound.WakeFrom = {
  by: ACCOUNTS.person,
  repoId: 7,
  number: 12,
  what: "comment",
  id: 34,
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
  {
    name: "a wake that says which comment it came from",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, from: wokeFrom },
    accepted: true,
  },
  {
    name: "a wake from something that isn't a comment or review",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, from: { ...wokeFrom, what: "issue" } },
    accepted: false,
  },
  {
    name: "a wake that says who addressed something to it, and when",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, asked: { by: ACCOUNTS.person, at: 900 } },
    accepted: true,
  },
  {
    name: "a wake asked for by a CI job, which can't",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, asked: { by: -1, at: 900 } },
    accepted: false,
  },
  { name: "a took", queue: Inbound.WAKE_QUEUE, message: took, accepted: true },
  {
    name: "a gone",
    queue: Inbound.WAKE_QUEUE,
    message: { ...took, kind: "gone" },
    accepted: true,
  },
  {
    name: "a wake with fields besides its own is read",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, writers: [ACCOUNTS.stranger] },
    accepted: true,
  },
  {
    name: "a wake for what a workflow job wrote, whose id is no account's",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, authors: [-1] },
    accepted: true,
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
