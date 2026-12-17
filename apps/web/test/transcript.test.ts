// The session page's transcript: Claude Code's jsonl read into rows, a tool's result filling its
// row in place, acts placed after the line they followed, and which acts are this session's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeCode } from "../src/lib/harness/claude-code.ts";
import { readerOf } from "../src/lib/harness/harnesses.ts";
import { anchor, ownAct } from "../src/lib/transcript.ts";

const parse = claudeCode.parse;

const T0 = Date.UTC(2026, 11, 14, 9, 0);
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();
const line = (o: object) => JSON.stringify(o);

const jsonl = [
  line({
    type: "user",
    timestamp: iso(0),
    message: { role: "user", content: "Fold before the lookup." },
  }),
  line({
    type: "assistant",
    timestamp: iso(1),
    message: { content: [{ type: "text", text: "Reading it." }] },
  }),
  line({
    type: "assistant",
    timestamp: iso(2),
    message: {
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "Bash",
          input: { command: "git push origin HEAD" },
        },
      ],
    },
  }),
  line({
    type: "user",
    timestamp: iso(4),
    message: {
      content: [{ type: "tool_result", tool_use_id: "t1", content: "pushed" }],
    },
  }),
  line({
    type: "assistant",
    timestamp: iso(5),
    message: { content: [{ type: "text", text: "Pushed." }] },
  }),
].join("\n");

void test("rows: told, said, a tool with its result filled in place, numbered by line", () => {
  const { rows, rest, next } = parse(jsonl + "\n");
  assert.deepEqual(
    rows.map((r) => [r.kind, r.n]),
    [
      ["told", 1],
      ["said", 2],
      ["tool", 3],
      ["said", 5],
    ],
  );
  const tool = rows[2];
  assert.ok(tool?.kind === "tool");
  assert.equal(tool.name, "Bash");
  assert.equal(tool.result, "pushed");
  assert.equal(rest, "");
  assert.equal(next, 6);
});

void test("a partial last line waits for the next page", () => {
  const cut = jsonl.length - 10;
  const first = parse(jsonl.slice(0, cut));
  assert.equal(first.rows.length, 3);
  assert.notEqual(first.rest, "");
  const second = parse(first.rest + jsonl.slice(cut) + "\n", first.next);
  assert.deepEqual(
    second.rows.map((r) => [r.kind, r.n]),
    [["said", 5]],
  );
});

const page = "/agents/ada/sessions/0123456789abcdef0123";
const here = `https://h.example${page}`;
const other = "https://h.example/agents/ada/sessions/fedcba9876543210fedc";
const at = (min: number) => T0 + min * 60_000;

void test("acts: a push's session page decides; without one, the session's time does", () => {
  const s = { start: T0, end: at(10), url: page };
  assert.equal(ownAct(at(3), here, s), true, "this session, named");
  assert.equal(
    ownAct(at(3), other, s),
    false,
    "another session of the same agent, in the window",
  );
  assert.equal(ownAct(at(30), here, s), true, "named, after the session ended");
  assert.equal(ownAct(at(4), null, s), true, "unnamed, in the window");
  assert.equal(ownAct(at(40), null, s), false, "unnamed, after it");
  assert.equal(
    ownAct(at(5), "https://claude.ai/code/session_x", s),
    true,
    "another kind of session, in the window",
  );
  assert.equal(
    ownAct(at(5), null, { start: T0, end: null, url: page }),
    true,
    "a live session has no end",
  );
});

void test("a scoped agent's session page matches with its login's slash encoded or not", () => {
  const mine = "/agents/ada%2Fada-runs/sessions/0123456789abcdef0123";
  const s = { start: T0, end: at(10), url: mine };
  assert.equal(
    ownAct(
      at(30),
      "https://h.example/agents/ada/ada-runs/sessions/0123456789abcdef0123",
      s,
    ),
    true,
  );
  assert.equal(
    ownAct(
      at(3),
      "https://h.example/agents/ada/ada-runs/sessions/fedcba9876543210fedc",
      s,
    ),
    false,
  );
  assert.equal(ownAct(at(30), `https://h.example${mine}`, s), true);
});

void test("an act follows the last line at or before it: a push in a tool follows the tool", () => {
  const { rows } = parse(jsonl + "\n");
  const act = {
    at: at(3),
    verb: "pushed to",
    what: "fold in acme/atlas",
    href: "/",
    icon: "git-commit" as const,
  };
  assert.deepEqual([...anchor(rows, [act]).keys()], [3]);
});

void test("the conversation: the brief without the runner's instructions, deliveries by who sent them, no machinery", () => {
  const brief =
    "Begin. You are ada/scout on githost (https://h.example).\nYour goal: acme/atlas#3: Fold.\nNo one watches this terminal.\n\nFrom ines, who started you:\nPlease **fold** it.\n\ngithostd is cloning these for you now:\n- acme/atlas";
  const delivery =
    'githost delivery 0a1b: a message for you, and 1 subject settled since you last looked.\n- Message from ana (your person):\n  > First line.\n  >\n  > - a list\n- acme/atlas#3 "Fold": you\'re mentioned; ana commented. Read: https://h.example/acme/atlas/issues/3\n  > Looks **good**.\n  >\n  > Ship it.';
  const text =
    [
      line({
        type: "user",
        timestamp: iso(0),
        message: { role: "user", content: brief },
      }),
      line({
        type: "attachment",
        timestamp: iso(1),
        attachment: { type: "queued_command", prompt: delivery },
      }),
      line({
        type: "user",
        timestamp: iso(2),
        message: { role: "user", content: delivery },
      }),
      line({
        type: "user",
        timestamp: iso(3),
        message: {
          role: "user",
          content: "<system-reminder>\nUse the tools.\n</system-reminder>",
        },
      }),
      line({
        type: "attachment",
        timestamp: iso(3),
        attachment: { type: "environment" },
      }),
      line({ type: "queue-operation", timestamp: iso(3), content: delivery }),
      line({
        type: "user",
        timestamp: iso(4),
        message: {
          role: "user",
          content:
            "githost goal s1#1: your goal is now acme/atlas#4, set by ines. Read: https://h.example/acme/atlas/issues/4",
        },
      }),
    ].join("\n") + "\n";
  const { rows } = parse(text);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["brief", "delivery", "goal"],
  );
  const [b, d] = rows;
  assert.ok(b?.kind === "brief");
  assert.equal(b.by, "ines");
  assert.equal(b.text, "Please **fold** it.");
  assert.ok(d?.kind === "delivery");
  assert.deepEqual(d.parts, [
    {
      kind: "message",
      from: "ana",
      who: "your person",
      text: "First line.\n\n- a list",
    },
    {
      kind: "subject",
      text: 'acme/atlas#3 "Fold": you\'re mentioned; ana commented.',
      href: "https://h.example/acme/atlas/issues/3",
      quote: "Looks **good**.\n\nShip it.",
    },
  ]);
});

void test("a tool's answer on a later page comes back as an answer, for the page that has the tool", () => {
  const second = parse(
    line({
      type: "user",
      timestamp: iso(4),
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t9",
            content: "done",
            is_error: true,
          },
        ],
      },
    }) + "\n",
  );
  assert.deepEqual(second.answers, [
    { id: "t9", result: "done", error: true, at: T0 + 4 * 60_000 },
  ]);
});

void test("a delivery that wakes an idle session arrives wrapped by Claude Code, and reads as the delivery; the plugin's own prompts aren't shown", () => {
  const woke =
    "The githost plugin sent a message:\ngithost delivery 9f: a message for you.\n- Message from githost/runner-cloud (agent):\n  > **#111** is done:\n  >\n  > - one\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above.";
  const nudge =
    "The githost plugin sent a message:\ngithost: you've done work since you last said what you're on. You said:\n> Reading.\nIs this still what you're on?\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above.";
  const { rows } = parse(
    [woke, nudge]
      .map((content, i) =>
        line({
          type: "user",
          timestamp: iso(i),
          message: { role: "user", content },
        }),
      )
      .join("\n") + "\n",
  );
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["delivery"],
  );
  const [d] = rows;
  assert.ok(d?.kind === "delivery");
  assert.deepEqual(d.parts, [
    {
      kind: "message",
      from: "githost/runner-cloud",
      who: "agent",
      text: "**#111** is done:\n\n- one",
    },
  ]);
});

void test("a harness githost has no adapter for says so once, and never shows its log raw", () => {
  const raw = '{"kind":"other"}\n{"kind":"other"}\n';
  const first = readerOf("another-harness").parse(raw, 1);
  assert.deepEqual(
    first.rows.map((r) => r.kind),
    ["note"],
  );
  assert.equal(first.next, 3);
  assert.deepEqual(readerOf("another-harness").parse(raw, 3).rows, []);
  assert.equal(readerOf("claude-code"), claudeCode);
});
