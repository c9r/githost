// A decision file's page from repo's record (lib/repo/decision.ts): who decided is the deciding
// commit's pusher where repo recorded one (decision-pusher), else its author; and the page names
// the pusher in its one people batch.
import { test } from "node:test";
import assert from "node:assert/strict";
import type * as Record_ from "@githost/repo/record";
import type { User } from "../src/lib/collab.ts";
import {
  decisionOf,
  decisionPeople,
  heardOf,
  reposElsewhere,
} from "../src/lib/repo/decision.ts";

const AUTHOR = 7;
const AGENT = 41;
const users = new Map<number, User>([
  [AUTHOR, { login: "ines", type: "User" }],
  [AGENT, { login: "builder-7", type: "Bot" }],
]);
const who = (id: number): User =>
  users.get(id) ?? { login: String(id), type: "User" };

const file: Record_.File = {
  path: "decisions/launch.md",
  oid: "f".repeat(40),
  project: "",
  kind: "decision",
  number: null,
  id: null,
  issue: null,
  title: "Launch date",
  front: { decided: "monday", options: ["monday", "friday"] },
  state: null,
  branch: null,
  diverged: false,
  added: {
    sha: "a".repeat(40),
    at: 1_000,
    author: { accountId: AUTHOR, name: "Ines" },
  },
  changed: {
    sha: "b".repeat(40),
    at: 2_000,
    author: { accountId: AUTHOR, name: "Ines" },
  },
  edited: true,
};
const facts = (
  pushedBy: { accountId: number; ownerId: number | null } | null,
  app: string | null = null,
): Record_.DecisionFacts => ({
  oid: "f".repeat(40),
  decided: {
    sha: "b".repeat(40),
    at: 2_000,
    author: { accountId: AUTHOR, name: "Ines" },
    pushedBy,
    app,
  },
  known: true,
  feedback: null,
});

void test("decided_by names the deciding commit's pusher where repo recorded one, else none", () => {
  const pushed = decisionOf(
    file,
    facts({ accountId: AGENT, ownerId: AUTHOR }),
    who,
  );
  assert.deepEqual(pushed.decided_by?.pusher, {
    login: "builder-7",
    kind: "agent",
    at: null,
  });
  assert.equal(pushed.decided_by.author.login, "ines");
  const before = decisionOf(file, facts(null), who);
  assert.equal(before.decided_by?.pusher, null);
});

void test("decided_by says which connected app the answer came through, else null", () => {
  const through = facts(
    { accountId: AUTHOR, ownerId: null },
    "Claude (claude.ai)",
  );
  assert.equal(
    decisionOf(file, through, who).decided_by?.app,
    "Claude (claude.ai)",
  );
  const page = facts({ accountId: AUTHOR, ownerId: null });
  assert.equal(decisionOf(file, page, who).decided_by?.app, null);
});

void test("decisionPeople names the pusher with the authors, for the page's one people batch", () => {
  const decision = facts({ accountId: AGENT, ownerId: AUTHOR });
  assert.deepEqual(
    decisionPeople({
      file: { ...file, body: "", bodyTruncated: false },
      decision,
      after: null,
    }),
    [AUTHOR, AUTHOR, AGENT],
  );
});

void test("heardOf keeps one entry for each account: what each was told about, and what it said back", () => {
  const told = {
    toldId: 1,
    accountId: AGENT,
    number: null,
    repo: null,
    why: null,
    byId: null,
    reached: true,
    at: 1,
    work: null,
  };
  const work = { number: 4, title: "Export", isPull: true, state: "open" };
  const heard = heardOf(
    {
      told: [
        told,
        {
          ...told,
          toldId: 2,
          number: 4,
          why: "It reads the file.",
          byId: AUTHOR,
          work: { ...work, state: "open" },
        },
      ],
      replies: [
        {
          replyId: 1,
          accountId: AGENT,
          text: "I looked.",
          question: "Change the totals too?",
          at: 3,
        },
      ],
    },
    who,
    new Set(),
  );
  assert.equal(heard.length, 1);
  assert.equal(heard[0]?.login, "builder-7");
  assert.deepEqual(
    heard[0].told.map((t) => [t.work?.number ?? null, t.by?.login ?? null]),
    [
      [null, null],
      [4, "ines"],
    ],
  );
  assert.deepEqual(heard[0].replies, [
    { at: 3, text: "I looked.", question: "Change the totals too?" },
  ]);
});

void test("heardOf lists work in another repository, and what was said back, only to a viewer who reads it", () => {
  const after = {
    told: [
      {
        toldId: 1,
        accountId: AGENT,
        number: 12,
        repo: "Acme/Secret",
        why: "It reads the file.",
        byId: AUTHOR,
        reached: true,
        at: 2,
        work: null,
      },
    ],
    replies: [
      {
        replyId: 1,
        accountId: AUTHOR,
        text: "I looked here.",
        question: null,
        at: 3,
      },
      {
        replyId: 2,
        accountId: AGENT,
        text: "It changes my export.",
        question: null,
        at: 4,
      },
    ],
  };
  assert.deepEqual(reposElsewhere(after, 100), ["acme/secret"]);
  const [reader] = heardOf(after, who, new Set(["acme/secret"]));
  assert.deepEqual(reader?.told[0]?.elsewhere, {
    repo: "Acme/Secret",
    number: 12,
  });
  assert.equal(reader.replies.length, 1);
  assert.deepEqual(
    heardOf(after, who, new Set()).map((h) => [h.login, h.replies.length]),
    [["ines", 1]],
  );
  // What they'd said before they were told of it stays.
  const before = { ...after, replies: [{ ...after.replies[1]!, at: 1 }] };
  assert.equal(heardOf(before, who, new Set())[0]?.replies.length, 1);
});
