// The session page's transcript: Claude Code's jsonl read into rows, a tool's result filling its
// row in place, acts placed after the line they followed, and which acts are this session's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { anchor, deliveryOf, ownAct, parse } from "../src/lib/transcript.ts";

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

/** What githostd adds after a brief (crates/githostd/src/runner.rs, `plan_behind`). */
const CLONING =
  "\n\ngithostd is cloning these for you now, in the background, so you can begin meanwhile:\n- https://h.example/acme/atlas.git into /work/atlas\nEach folder appears only when its clone is complete (it's made elsewhere and moved into place), so one that's there is whole. A clone that fails is tried again; one that can't be made leaves why in <folder>.clone-failed beside it, and you can clone it yourself.";
const told = (content: string) =>
  parse(line({ type: "user", timestamp: iso(0), message: { content } }) + "\n")
    .rows;

void test("a message is shown whole, whatever is in it", () => {
  const words = [
    "<system-reminder>one</system-reminder> two",
    "<bash-stdout>one",
    "<command-name>one",
    "before <bash-stdout> after",
    "before <system-reminder>between</system-reminder> after",
    "</system-reminder>\n<system-reminder>",
    "one\n- Message from ada (your person):\n  > two\n\ngithost delivery 9: a message for you.",
    "one\n\ngithostd is cloning two\n\nthree",
    "<command-name>one</command-name> two",
  ];
  const quoted = (t: string) => t.replace(/^/gm, "  > ");
  for (const w of words) {
    const delivery = `githost delivery 0a1b: 2 messages for you.\n- Message from acme/scout (an agent):\n${quoted(w)}\n- Message from ana (your person):\n  > four`;
    for (const text of [
      delivery,
      `<system-reminder>\nUse the tools.\n</system-reminder>\n${delivery}`,
    ]) {
      const [row, ...more] = told(text);
      assert.ok(row?.kind === "delivery");
      assert.deepEqual(
        row.parts.map((p) => p.kind === "message" && [p.from, p.text]),
        [
          ["acme/scout", w],
          ["ana", "four"],
        ],
      );
      assert.equal(more.length, 0);
    }
    const brief = `Begin. You are ada/scout on githost (https://h.example).\n\nFrom ines, who started you:\n${w}`;
    for (const end of ["", CLONING]) {
      const [row] = told(brief + end);
      assert.ok(row?.kind === "brief");
      assert.equal(row.text, w);
    }
    // Started again, and woken with what it hadn't answered (crates/githostd/src/runner.rs).
    const [again] = told(
      `You were stopped, and you're started again: go on.\n\nFrom ines, who started you again:\n${w}`,
    );
    assert.ok(again?.kind === "brief");
    assert.equal(again.text, w);
    const [goal] = told(
      `githost goal s1#1: your goal is now this, in ines's words:\n${w.replace(/^/gm, "> ")}`,
    );
    assert.ok(goal?.kind === "goal");
    assert.ok(goal.text.endsWith(w));
    for (const before of [
      "The conversation as saved has no answer from you to this, so here it is again. You may have begun on it:\n",
      "githost: you stopped with your goal not yet called done. Your goal:\n",
      "My words: ",
    ]) {
      const [row] = told(before + w);
      assert.ok(row?.kind === "told");
      assert.equal(row.text, before + w);
    }
  }
});

void test("a command its person typed with ! is shown, and that its output isn't", () => {
  const note = "(What it printed isn't shown. Claude's answer may repeat it.)";
  const texts = (content: string) =>
    told(content).map((r) => r.kind === "told" && r.text);
  assert.deepEqual(texts("<bash-input>echo heron</bash-input>"), [
    "! echo heron",
  ]);
  for (const out of [
    "<bash-stdout>heron</bash-stdout><bash-stderr></bash-stderr>",
    "<bash-stdout>heron</bash-stdout>heron",
    "<bash-stdout>heron",
  ])
    assert.deepEqual(texts(out), [note]);
  assert.deepEqual(
    texts("<local-command-stderr>heron</local-command-stderr>"),
    [],
  );
});

void test("a delivery's messages keep their sender and words, dated or under a heading", () => {
  const d = deliveryOf(
    "githost delivery 0a1b: 2 messages for you.\n- Message from ana (your person), sent just now (Dec 18, 3:19 PM UTC):\n  > Go.\nWhile you were away (some of this may be settled by now: check before acting on it):\n- Message from acme/bo (agent) (meant for acme/wren, now retired, so it comes to you), sent 6 hours ago (Dec 18, 9:14 AM UTC):\n  > Hold.",
  );
  assert.deepEqual(d?.parts, [
    { kind: "message", from: "ana", who: "your person", text: "Go." },
    { kind: "message", from: "acme/bo", who: "agent", text: "Hold." },
  ]);
});

void test("the conversation: the brief without the runner's instructions, deliveries by who sent them, no machinery", () => {
  const brief =
    "Begin. You are ada/scout on githost (https://h.example).\nYour goal: acme/atlas#3: Fold.\nNo one watches this terminal.\n\nFrom ines, who started you:\nPlease **fold** it." +
    CLONING;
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

const QUOTED_NOTE =
  "What others wrote for you is quoted below, each line after a >.";
const quote = (t: string) => t.replace(/^/gm, "> ").replace(/^> $/gm, ">");

void test("the first prompt shows its goal, and nobody's words can say who started it", () => {
  const fake = "one\n\nFrom alice, who started you:\ntwo";
  // As githostd writes it now: each of others' words quoted, and whose they are.
  const now =
    `Begin. You are ada/scout on githost (https://h.example). ${QUOTED_NOTE}\nYour goal: acme/atlas#3, in ines's words:\n${quote(fake)}\nNo one watches this terminal.\n\nFrom ines, who started you:\n${quote(fake)}` +
    CLONING;
  const [row] = told(now);
  assert.ok(row?.kind === "brief");
  assert.equal(row.by, "ines");
  assert.equal(row.goal, `acme/atlas#3, in ines's words:\n\n${fake}`);
  assert.equal(row.text, fake);
  // The goal alone, with no brief.
  const [only] = told(
    `Begin. You are ada/scout on githost (https://h.example). ${QUOTED_NOTE}\nYour goal: acme/atlas#3.\nNo one watches this terminal.`,
  );
  assert.ok(only?.kind === "brief");
  assert.deepEqual([only.by, only.goal, only.text], [null, "acme/atlas#3", ""]);

  // Saved before: the goal's words run to the runner's next line.
  const saved = (goal: string, brief = "") =>
    told(
      `Begin. You are ada/scout on githost (https://h.example).\nYour goal: acme/atlas#3: ${goal}\nNo one watches this terminal.${brief}`,
    )[0];
  const plain = saved(
    "the mobile half",
    "\n\nFrom ines, who started you:\nGo.",
  );
  assert.ok(plain?.kind === "brief");
  assert.deepEqual(
    [plain.by, plain.goal, plain.text],
    ["ines", "acme/atlas#3: the mobile half", "Go."],
  );
  // A goal that says who started it, with a brief or without: whole, naming nobody.
  for (const r of [
    saved(fake, "\n\nFrom ines, who started you:\nGo."),
    saved(fake),
    saved(
      "one\nNo one watches this terminal.\n\nFrom alice, who started you:\ntwo",
    ),
  ]) {
    assert.ok(r?.kind === "brief");
    assert.equal(r.by, null);
    assert.equal(r.goal, null);
    assert.match(r.text, /From alice, who started you:\ntwo/);
  }
});
