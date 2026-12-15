// The session page's transcript: Claude Code's jsonl read into rows, a tool's result filling its
// row in place, acts placed after the line they followed, and which acts are this session's.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  anchor,
  HOLD_BYTES,
  holds,
  ownAct,
  parse,
} from "../src/lib/transcript.ts";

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

void test("a page holds HOLD_BYTES from where it starts, wherever that is, and reads no further", () => {
  assert.equal(holds(0, HOLD_BYTES - 1), true);
  assert.equal(holds(0, HOLD_BYTES), false);
  assert.equal(holds(HOLD_BYTES, HOLD_BYTES), true);
  assert.equal(holds(HOLD_BYTES, 2 * HOLD_BYTES), false);
});
