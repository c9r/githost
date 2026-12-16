// The file a person's answer to an assumption is kept in (lib/repo/assumption.ts): one belief, one
// path; the belief and the sentence read back as they were written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { frontOf, frontValue } from "@githost/lib/front-matter";
import {
  answerFile,
  saysOnlyWhoAssumed,
  answerPath,
  assumptionPath,
  beliefKey,
  beliefRefOf,
} from "../src/lib/repo/assumption.ts";

const ref = { agent: "Ines/Wren", status: 41, n: 2 };
const BELIEF = "Nobody outside calls v1: I searched this repository only.";

void test("a belief's address reads back, and one that names none is refused", () => {
  const url = new URL(
    assumptionPath("ines/pulse", ref),
    "https://githost.test",
  );
  assert.equal(url.pathname, "/ines/pulse/decisions/assumption");
  assert.deepEqual(beliefRefOf(url.searchParams), ref);
  assert.equal(beliefKey(ref), "ines/wren#41.2");
  for (const q of [
    "agent=ines/wren&status=41",
    "agent=wren&status=41&belief=1",
    "agent=ines/wren&status=41&belief=0",
    "agent=ines/../x&status=1&belief=1",
    "agent=ines/wren&status=4.1&belief=1",
  ])
    assert.equal(beliefRefOf(new URLSearchParams(q)), undefined, q);
});

void test("the file goes in the project its issue is in, under a name only this belief has", () => {
  const name =
    "decisions/nobody-outside-calls-v1-i-searched-this-reposito-wren-41-2.md";
  assert.equal(answerPath(ref, BELIEF, undefined), name);
  assert.equal(answerPath(ref, BELIEF, "issues/x.md"), name);
  assert.equal(answerPath(ref, BELIEF, "web/issues/x.md"), `web/${name}`);
  assert.equal(
    answerPath(ref, "日本語だけ", undefined),
    "decisions/wren-41-2.md",
  );
});

void test("the sentence reads back as it was written, whatever it starts with", () => {
  for (const said of [
    "Our phone app does, on v1.",
    '"v1" is what the phone app calls: # included',
    "[sic] it does",
    "- no",
  ]) {
    const file = answerFile(ref, BELIEF, 0, "ines", said);
    // The page that says who assumed it leaves that line out, and nothing anyone added to it.
    const body = file.split("---\n").at(-1) ?? "";
    assert.equal(saysOnlyWhoAssumed(body), true);
    assert.equal(saysOnlyWhoAssumed(body + "\nAnd the app does too.\n"), false);
    const lines = frontOf(file)?.lines ?? [];
    assert.equal(frontValue(lines, "decided"), said);
    assert.equal(frontValue(lines, "assumed_by"), "Ines/Wren");
    assert.equal(frontValue(lines, "status"), "41.2");
    assert.match(file, new RegExp(`\n# ${BELIEF}\n`));
  }
  const two = answerFile(ref, "One\n---\n# Two", 0, "ines", "No.\ndecided: x");
  assert.equal(
    frontValue(frontOf(two)?.lines ?? [], "decided"),
    "No. decided: x",
  );
  assert.match(two, /\n# One --- # Two\n/);
});

void test("an answer with no repository yet goes to the page that asks which", () => {
  const asked = { agent: "ines/wren", status: 41, n: 2 };
  assert.equal(
    assumptionPath(null, asked),
    "/agents/assumption?agent=ines%2Fwren&status=41&belief=2",
  );
  assert.match(
    assumptionPath("geo/orbit", asked),
    /^\/geo\/orbit\/decisions\/assumption\?/,
  );
});
