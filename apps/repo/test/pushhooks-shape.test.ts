// A registered hook crosses two parsers on its way to the Repo's table: the leaf's answer, checked
// (pushhooks-check.ts), and a push's verdict, read back from RepoService's body (pushhooks-messages.ts).
// Each copies field by field, so a field one leaves out is lost without a word: `start` was, for a
// register.ts landed by git push (every start then said its matcher named no agent). The hook below
// has every field, so a new one fails to compile here until it's added, and a parser that drops it
// fails the comparison. Some fields belong to one event (`work` to a push, `schedule` to a schedule):
// each is checked on a hook of its own event.
import { describe, expect, it } from "vitest";
import type { RegisteredHook } from "@githost/hooks/types";
import { checkRegistered } from "../src/pushhooks/pushhooks-check.ts";
import { parseVerdict } from "../src/pushhooks/pushhooks-messages.ts";

const EVERY: Required<RegisteredHook> = {
  module: "register.ts",
  name: "fix",
  event: "push",
  ref: ["refs/heads/main"],
  paths: ["src/**"],
  content: true,
  partial: true,
  work: true,
  catches: true,
  from: "anyone",
  start: "octo/fixer",
  schedule: { every: "day", at: "07:00" },
};

// `work` is a push's alone and `schedule` a schedule's: each field on the event that has it.
const { schedule: _schedule, ...ON_PUSH } = EVERY;
const ON_SCHEDULE: RegisteredHook = {
  ...EVERY,
  name: "tick",
  event: "schedule",
  work: false,
};
const HOOKS: readonly RegisteredHook[] = [ON_PUSH, ON_SCHEDULE];

describe("a registered hook's every field", () => {
  it("survives the leaf's answer, checked", () => {
    const answered = HOOKS.map(({ module: _module, ...h }) => h);
    expect(checkRegistered({ hooks: answered })).toEqual(answered);
  });

  it("survives a push's verdict, read back", () => {
    const verdict = parseVerdict({
      judgedBy: null,
      refused: [],
      lines: [],
      runs: [],
      registration: {
        ref: "refs/heads/main",
        registration: {
          tree: "a".repeat(40),
          bundle: "b".repeat(40),
          hooks: HOOKS,
          builtins: { "keep-comments": null },
          permissions: null,
        },
        code: null,
      },
      registered: true,
    });
    expect(verdict?.registration?.registration?.hooks).toEqual(HOOKS);
  });
});
