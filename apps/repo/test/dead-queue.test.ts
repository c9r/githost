// repo's githost-dead consumer: what each kind of dead message is logged as, and that nothing private
// a message carries reaches the log.
import type { Message, MessageBatch } from "@cloudflare/workers-types";
import type * as Inbound from "@githost/lib/inbound";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Dead from "../src/dead/dead-queue.ts";
import type * as Webhooks from "../src/webhooks/webhooks.ts";

const wake: Inbound.WakeMessage = {
  kind: "wake",
  agentId: 41,
  authors: [7],
  reasons: ["mention"],
  at: 1,
};
const took: Inbound.TookMessage = { kind: "took", agentId: 41, at: 1 };
const moved: Inbound.SessionMovedMessage = {
  kind: "session/moved",
  agentId: 41,
  session: "PRIVATE session",
  runner: "PRIVATE laptop",
  seq: 3,
  state: "asleep",
  why: "PRIVATE reason",
  nativeId: "PRIVATE id",
  workdir: "/Users/PRIVATE/work", // paths-ok: a fixture
  kept: [
    {
      repo: "PRIVATE/repo",
      ref: "refs/heads/PRIVATE",
      sha: null,
      result: null,
      notes: ["PRIVATE note"],
    },
  ],
};
const left: Inbound.MemberLeftMessage = {
  kind: "member-left",
  orgId: 9,
  memberId: 7,
  at: 1,
};
const usage: Inbound.UsageNoticeMessage = {
  kind: "usage-notice",
  tenantId: 9,
  metric: "ci",
  period: "2026-12",
  level: 80,
  used: 1600,
  included: 2000,
  plan: "PRIVATE plan",
  at: 1,
};
const leaked: Inbound.CredentialLeakedMessage = {
  kind: "credential-leaked",
  accountId: 9,
  hashes: ["a".repeat(64)],
  where: "in a push to PRIVATE/repo",
};
const delivery: Webhooks.DeliveryMessage = {
  repoId: 12,
  webhookId: 3,
  event: "push",
  action: null,
  eventSeq: 88,
  guid: "5f0c1a2e-0000-4000-8000-000000000001",
  redeliver: null,
};

const KNOWN: readonly (readonly [unknown, string])[] = [
  [wake, "a wake: agent 41"],
  [took, "a wake's answer: agent 41"],
  [{ ...took, kind: "gone" }, "word that nothing listens: agent 41"],
  [moved, "a session's move to asleep: agent 41"],
  [left, "a member's leaving: organization 9, member 7"],
  [usage, "a usage notice: account 9, ci 80%"],
  [
    leaked,
    `githost credentials NOT ENDED: account 9, hashes ${"a".repeat(64)}`,
  ],
  [
    delivery,
    "a webhook delivery: repository 12, webhook 3, push, delivery 5f0c1a2e-0000-4000-8000-000000000001",
  ],
  [
    { repo: "r12", job_id: "j-1", error: "PRIVATE: no such path" },
    "a pack job's report: repository 12, job j-1",
  ],
];

const message = (
  body: unknown,
  id: string,
): Message<unknown> & { acked: boolean } => ({
  id,
  timestamp: new Date("2026-12-15T10:00:00Z"),
  body,
  attempts: 1,
  acked: false,
  ack() {
    this.acked = true;
  },
  retry() {
    throw new Error("a dead letter is never sent again");
  },
});

describe("githost-dead", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says what each message was and whose", () => {
    for (const [body, says] of KNOWN) expect(Dead.describe(body)).toBe(says);
  });

  it("logs a line for each message in a batch, with nothing private in it", () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const bodies: unknown[] = [
      ...KNOWN.map(([body]) => body),
      // Shapes no consumer sends: a field that isn't what it should be, and things that aren't messages.
      { kind: "wake", agentId: "PRIVATE" },
      { kind: "session/moved", agentId: 41, state: "PRIVATE state" },
      { repo: "PRIVATE/repo", job_id: "j-1" },
      { PRIVATE: "PRIVATE" },
      "PRIVATE",
      null,
    ];
    const batch: Pick<MessageBatch<unknown>, "messages"> = {
      messages: bodies.map((b, i) => message(b, "m" + String(i))),
    };
    Dead.processBatch(batch as MessageBatch<unknown>);
    expect(lines).toHaveLength(bodies.length);
    expect(lines.join("\n")).not.toContain("PRIVATE");
    expect(lines[0]).toBe(
      "githost-dead: a wake: agent 41 (message m0, sent 2026-12-15T10:00:00.000Z)",
    );
    expect(lines.at(-1)).toContain("a message of no known shape (message m14");
  });
});
