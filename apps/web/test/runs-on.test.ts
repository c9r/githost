// The model and effort a page says an agent runs on next, and what its form sends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MODELS, modelLabel } from "@githost/lib/agent-model";
import {
  startsOnWords,
  NEW_RUNS_ON,
  UNCHOSEN,
  choicesOf,
  nextRunsOn,
  postedRunsOn,
  runsOnWords,
  pickedWords,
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
    choicesOf(
      { value: "other-1", chosen: true, role: false },
      MODELS,
      modelLabel,
    ).slice(0, 2),
    [
      { value: UNCHOSEN, label: "No choice" },
      { value: "other-1", label: "other-1" },
    ],
  );
  assert.deepEqual(postedRunsOn(form({ model: "", effort: "" })), {
    model: undefined,
    effort: undefined,
    wrong: null,
  });
});

void test("a form takes a choice back, and a model typed by name goes before the one selected", () => {
  assert.deepEqual(postedRunsOn(form({ model: UNCHOSEN, effort: UNCHOSEN })), {
    model: null,
    effort: null,
    wrong: null,
  });
  assert.equal(
    postedRunsOn(form({ model: "claude-haiku-5-5", "model-name": "next-1" }))
      .model,
    "next-1",
  );
  assert.match(
    postedRunsOn(form({ "model-name": "--print" })).wrong ?? "",
    /^That isn't a model's name/,
  );
});

void test("a value from its role's file is said to be read again at the start", () => {
  const ran = {
    model: "claude-haiku-5-5",
    effort: "low",
    modelFrom: "role",
    effortFrom: "creator",
  } as const;
  const next = nextRunsOn(none, ran, true);
  assert.equal(next.model.role, true);
  assert.equal(next.effort.role, false);
});

void test("a word that reads as a flag is refused in words", () => {
  assert.match(
    postedRunsOn(form({ model: "--print" })).wrong ?? "",
    /^That isn't a model's name/,
  );
  assert.match(
    postedRunsOn(form({ effort: "-x" })).wrong ?? "",
    /^That isn't an effort level/,
  );
});

void test("the line says what's picked: an option's label, a model typed by name, and a choice taken back", () => {
  const haiku = { value: "claude-haiku-5-5", label: "Haiku 5.5" };
  const low = { value: "low", label: "low" };
  const none = { value: UNCHOSEN, label: "No choice" };
  assert.equal(pickedWords(haiku, low, ""), "Haiku 5.5, low effort");
  assert.equal(pickedWords(haiku, low, "next-1"), "next-1, low effort");
  assert.equal(
    pickedWords(none, none, ""),
    "model not chosen, effort not chosen",
  );
  assert.equal(
    pickedWords(
      { value: "", label: "Its creator’s" },
      { value: "", label: "Its creator’s" },
      "",
    ),
    "Its creator’s, its creator’s effort",
  );
});

void test("what a grant lets it start agents on reads as a sentence, and nothing where it limits neither", () => {
  assert.equal(
    startsOnWords({
      models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
      effortMax: "high",
    }),
    "Can start agents on Sonnet 5.5 and Haiku 5.5, up to high effort.",
  );
  assert.equal(
    startsOnWords({ models: null, effortMax: "high" }),
    "Can start agents up to high effort.",
  );
  assert.equal(
    startsOnWords({ models: ["claude-sonnet-5-5"], effortMax: null }),
    "Can start agents on Sonnet 5.5.",
  );
  assert.equal(
    startsOnWords({
      models: ["claude-opus-5-5", "claude-sonnet-5-5", "x-model"],
      effortMax: null,
    }),
    "Can start agents on Opus 5.5, Sonnet 5.5 and x-model.",
  );
  assert.equal(
    startsOnWords({ models: [], effortMax: null }),
    "Can't start agents on any model.",
  );
  assert.equal(startsOnWords({ models: null, effortMax: null }), null);
  assert.equal(startsOnWords(null), null);
});
