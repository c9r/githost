// The model and effort a page says an agent runs on next, and what its form sends.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MODELS,
  NEW_RUNS_ON,
  choicesOf,
  modelLabel,
  nextRunsOn,
  postedRunsOn,
  runsOnWords,
} from "../src/lib/runs-on.ts";

const none = { model: null, effort: null };
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

void test("a model reads as its name; one githost doesn't know reads as it is", () => {
  assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelLabel("claude-opus-5"), "Opus 5");
  for (const m of ["opus", "gpt-5.2-codex", "claude-opus-4-20250514"])
    assert.equal(modelLabel(m), m);
});

void test("what's next: what was chosen, else what it last got from its role or maker, else the default", () => {
  const ran = {
    model: "claude-haiku-5-5",
    effort: "max",
    modelFrom: "role",
    effortFrom: "chosen",
  } as const;
  assert.equal(
    runsOnWords(
      nextRunsOn({ model: "claude-fable-5-2", effort: "high" }, ran, false),
    ),
    "Fable 5.2, high effort",
  );
  // The effort was one start's choice, since taken back: the default again.
  assert.equal(
    runsOnWords(nextRunsOn(none, ran, false)),
    "Haiku 5.5, medium effort",
  );
  assert.deepEqual(nextRunsOn(none, undefined, false), NEW_RUNS_ON);
  assert.equal(
    runsOnWords(nextRunsOn(none, undefined, true)),
    "as its creator’s",
  );
});

void test("leaving a field alone posts nothing, so the agent goes on following its role or maker", () => {
  const open = choicesOf(NEW_RUNS_ON.model, MODELS, modelLabel);
  assert.deepEqual(open[0], { value: "", label: "Opus 5.5" });
  assert.equal(open.length, MODELS.length);
  // Chosen, and not one of the offered: kept, by its own name.
  assert.deepEqual(
    choicesOf({ value: "other-1", chosen: true }, MODELS, modelLabel)[0],
    { value: "other-1", label: "other-1" },
  );
  assert.deepEqual(postedRunsOn(form({ model: "", effort: "" })), {
    model: undefined,
    effort: undefined,
    wrong: null,
  });
});

void test("a word that reads as a flag is refused in words", () => {
  assert.match(
    postedRunsOn(form({ model: "--print" })).wrong ?? "",
    /^model is/,
  );
  assert.match(postedRunsOn(form({ effort: "-x" })).wrong ?? "", /^effort is/);
});
