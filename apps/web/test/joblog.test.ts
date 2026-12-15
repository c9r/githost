// lib/joblog.ts: log lines, ANSI colour (SGR) to theme classes, sections by step.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ansi,
  holdLines,
  lines,
  LOG_STORE_MS,
  type LogLine,
  logProgress,
  tailText,
} from "../src/lib/joblog.ts";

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

void test("a log read from past its start begins at its first whole line", () => {
  assert.equal(tailText("a\nb\n", 0), "a\nb\n");
  assert.equal(tailText("rt of a\nb\nc\n", 100), "b\nc\n");
  assert.equal(tailText("no newline", 100), "");
});

void test("the live log holds LOG_HOLD_LINES at most, keeping each step's heading", () => {
  const all: LogLine[] = [];
  for (let s = 0; s < 3; s++) {
    all.push({ n: all.length + 1, text: `Run step ${s}`, group: true });
    for (let i = 0; i < 10; i++)
      all.push({ n: all.length + 1, text: `${s}.${i}` });
  }
  assert.equal(all.length, 33);
  const kept = holdLines(all, 12);
  assert.equal(kept.lines.length, 12);
  assert.equal(kept.dropped, 21);
  // Every heading stays; the newest lines stay; the oldest body lines go.
  assert.deepEqual(
    kept.lines.filter((l) => l.group === true).map((l) => l.text),
    ["Run step 0", "Run step 1", "Run step 2"],
  );
  assert.equal(kept.lines.at(-1)?.text, "2.9");
  assert.equal(
    kept.lines.some((l) => l.text === "0.0"),
    false,
  );
  assert.equal(holdLines(all, 100).dropped, 0);
});

void test("a live log is whole, cut where its runner stopped, or still coming", () => {
  const now = Date.parse("2026-12-15T12:00:00Z");
  const ended = (ago: number) => ({
    status: "completed",
    completed_at: new Date(now - ago).toISOString(),
  });
  const running = { status: "in_progress", completed_at: null };
  const page = { after: 2, complete: false, parts: 4, next: 4, text: "x\n" };
  assert.equal(logProgress(running, page, now), "live");
  // Its whole log is stored a moment after the job ends.
  assert.equal(logProgress(ended(1000), page, now), "live");
  assert.equal(
    logProgress(ended(1000), { ...page, complete: true }, now),
    "whole",
  );
  // Long ended and never stored: the runner died, and what it posted is all there is.
  const old = ended(LOG_STORE_MS + 1);
  assert.equal(logProgress(old, page, now), "cut");
  assert.equal(logProgress(old, { ...page, parts: 9 }, now), "live");
  assert.equal(
    logProgress(old, { ...page, after: 0, parts: 0, next: 0, text: "" }, now),
    "none",
  );
  // Stored while this reader was behind: the parts it hadn't read are gone.
  assert.equal(
    logProgress(ended(1000), { ...page, complete: true, text: "" }, now),
    "moved",
  );
});
