// lib/joblog.ts: log lines, ANSI colour (SGR) to theme classes, sections by step.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ansi, lines } from "../src/lib/joblog.ts";

const E = "\x1b";

void test("plain lines have no spans; stamps and ##[endgroup] go", () => {
  const { lines: ls, rest } = lines(
    "2026-12-09T10:00:00.000Z hello\n##[endgroup]\n2026-12-09T10:00:01Z ##[error]bad\npart",
  );
  assert.deepEqual(ls, [
    { n: 1, text: "hello" },
    { n: 2, text: "bad", level: "error" },
  ]);
  assert.equal(rest, "part");
});

void test("SGR colours become theme classes; resets end them", () => {
  const a = ansi(
    `${E}[32m✓${E}[39m src/a.test.ts ${E}[2m(6 tests)${E}[22m ${E}[1;31mFAIL${E}[0m`,
  );
  assert.equal(a.text, "✓ src/a.test.ts (6 tests) FAIL");
  assert.deepEqual(a.spans, [
    { text: "✓", c: "a-green" },
    { text: " src/a.test.ts " },
    { text: "(6 tests)", c: "a-muted" },
    { text: " " },
    { text: "FAIL", c: "a-red a-b" },
  ]);
});

void test("bright, 256-colour (first 16) and true colour; backgrounds dropped", () => {
  assert.deepEqual(ansi(`${E}[91mx`).spans, [{ text: "x", c: "a-red" }]);
  assert.deepEqual(ansi(`${E}[38;5;4mx`).spans, [{ text: "x", c: "a-blue" }]);
  assert.equal(ansi(`${E}[38;5;200mx`).spans, undefined);
  assert.equal(ansi(`${E}[38;2;1;2;3mx${E}[41my`).spans, undefined);
  assert.equal(ansi(`${E}[37mwhite`).spans, undefined);
});

void test("other escapes and control bytes are removed; CR keeps the last frame", () => {
  assert.equal(ansi(`${E}[2K${E}[1Gdone${E}]0;title\x07!\x08`).text, "done!");
  assert.equal(
    ansi(`${E}]8;;https://x.test${E}\\link${E}]8;;${E}\\`).text,
    "link",
  );
  assert.equal(ansi("10%\r50%\r100%").text, "100%");
  assert.equal(ansi("a\tb").text, "a\tb");
});

void test("colour carries across lines and chunks, as in a terminal", () => {
  const one = lines(`${E}[33mwarn one\nwarn two${E}[0m\nplain\n`);
  assert.deepEqual(
    one.lines.map((l) => l.spans),
    [
      [{ text: "warn one", c: "a-yellow" }],
      [{ text: "warn two", c: "a-yellow" }],
      undefined,
    ],
  );
  const a = lines(`${E}[36mstart\n`);
  const b = lines("next\n", 2, a.st);
  assert.deepEqual(b.lines[0]?.spans, [{ text: "next", c: "a-cyan" }]);
});

void test("group, error and warning markers come off the spans too", () => {
  const [g, e] = lines(
    `##[group]Run ${E}[1mpnpm test${E}[0m\n##[error]${E}[31mboom${E}[0m\n`,
  ).lines;
  assert.ok(g !== undefined && e !== undefined);
  assert.equal(g.text, "Run pnpm test");
  assert.deepEqual(g.spans, [
    { text: "Run " },
    { text: "pnpm test", c: "a-b" },
  ]);
  assert.equal(e.level, "error");
  assert.deepEqual(e.spans, [{ text: "boom", c: "a-red" }]);
});
