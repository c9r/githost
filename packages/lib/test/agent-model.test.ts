// The models and efforts a form suggests, and how each is named.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RUNS_ON,
  EFFORTS,
  MODELS,
  isEffortName,
  isModelName,
  modelLabel,
  ranOnOf,
} from "../src/agent-model.ts";

void test("what's suggested can be started on, the default among it", () => {
  assert.equal(MODELS[0], DEFAULT_RUNS_ON.model);
  assert.ok(EFFORTS.includes(DEFAULT_RUNS_ON.effort));
  assert.ok(MODELS.every(isModelName) && EFFORTS.every(isEffortName));
});

void test("a model reads as its name; one githost doesn't know reads as it is", () => {
  assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelLabel("claude-opus-5"), "Opus 5");
  for (const m of ["opus", "gpt-5.2-codex", "claude-opus-4-20250514"])
    assert.equal(modelLabel(m), m);
});

void test("what ran is a model and an effort, or a model with no effort setting; anything else is dropped", () => {
  const ran = { model: "claude-opus-5-5", effort: "high" };
  assert.deepEqual(ranOnOf({ ...ran, extra: 1 }), ran);
  assert.deepEqual(ranOnOf({ model: "claude-haiku-4-5" }), {
    model: "claude-haiku-4-5",
    effort: null,
  });
  for (const bad of [
    null,
    "x",
    {},
    { ...ran, model: "-p" },
    { ...ran, effort: 3 },
  ])
    assert.equal(ranOnOf(bad), undefined);
});
