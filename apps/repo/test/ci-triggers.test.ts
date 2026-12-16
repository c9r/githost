// The Repo's reading of a workflow's `on:`, for the runs it shows queued before a runner judges them.
import { describe, expect, it } from "vitest";
import * as CiTriggers from "../src/ci/ci-triggers.ts";

const push = (ref: string): CiTriggers.TriggerEvent => ({ name: "push", ref });
const starts = (content: string, e: CiTriggers.TriggerEvent) =>
  CiTriggers.triggerOf(content, e).starts;

describe("CiTriggers", () => {
  it("says what running a workflow by hand asks for, and that others can't be", () => {
    const of = CiTriggers.dispatchInputsOf;
    expect(of("on: workflow_dispatch")).toEqual([]);
    expect(of("on: [push, workflow_dispatch]")).toEqual([]);
    expect(of("on:\n  workflow_dispatch:\n")).toEqual([]);
    expect(of("on: push")).toBeNull();
    expect(of("on:\n  push:\n")).toBeNull();
    expect(of("on: [")).toBeNull();
    expect(
      of(
        [
          "on:",
          "  workflow_dispatch:",
          "    inputs:",
          "      where:",
          "        description: Where to",
          "        type: choice",
          "        required: true",
          "        options: [staging, production]",
          "        default: staging",
          "      dry: { type: boolean, default: true }",
          "      count: { type: number, default: 3 }",
          "      note:",
        ].join("\n"),
      ),
    ).toEqual([
      {
        name: "where",
        description: "Where to",
        required: true,
        default: "staging",
        kind: "choice",
        options: ["staging", "production"],
      },
      {
        name: "dry",
        description: null,
        required: false,
        default: "true",
        kind: "boolean",
        options: [],
      },
      {
        name: "count",
        description: null,
        required: false,
        default: "3",
        kind: "number",
        options: [],
      },
      {
        name: "note",
        description: null,
        required: false,
        default: "",
        kind: "string",
        options: [],
      },
    ]);
  });

  it("reads `on:` as a name, a list or a map, and the workflow's name", () => {
    expect(starts("on: push", push("refs/heads/main"))).toBe(true);
    expect(starts("on: [pull_request, push]", push("refs/heads/a"))).toBe(true);
    expect(starts("on: pull_request", push("refs/heads/a"))).toBe(false);
    expect(starts("on:\n  push:\n", push("refs/heads/a"))).toBe(true);
    expect(starts("on:\n  workflow_dispatch:\n", push("refs/heads/a"))).toBe(
      false,
    );
    expect(
      CiTriggers.triggerOf("name: Lint\non: push", push("refs/heads/a")).name,
    ).toBe("Lint");
    expect(
      CiTriggers.triggerOf("on: push", push("refs/heads/a")).name,
    ).toBeNull();
  });

  it("leaves to the runner what it can't judge: no readable on:, names that aren't text, a bad pattern", () => {
    const main = push("refs/heads/main");
    for (const file of [
      "jobs: {}",
      "on:\njobs: {}",
      "on: 3",
      "on:\n  push:\n    branches: [1.0]\n",
      "on:\n  push:\n    branches: ['[z-a]']\n",
      "on: [push",
      "",
    ])
      expect(starts(file, main), file).toBe(true);
  });

  it("applies a push's branches and tags as GitHub does: only one kind filters out the other", () => {
    const branches = "on:\n  push:\n    branches: [main, 'release/**']\n";
    expect(starts(branches, push("refs/heads/main"))).toBe(true);
    expect(starts(branches, push("refs/heads/release/1/x"))).toBe(true);
    expect(starts(branches, push("refs/heads/topic"))).toBe(false);
    expect(starts(branches, push("refs/tags/v1"))).toBe(false);
    const tags = "on:\n  push:\n    tags: ['v*']\n";
    expect(starts(tags, push("refs/tags/v1"))).toBe(true);
    expect(starts(tags, push("refs/heads/main"))).toBe(false);
    const ignore = "on:\n  push:\n    branches-ignore: ['wip/*']\n";
    expect(starts(ignore, push("refs/heads/wip/a"))).toBe(false);
    expect(starts(ignore, push("refs/heads/main"))).toBe(true);
    // The last match wins: a negation after a broader pattern excludes.
    const neg = "on:\n  push:\n    branches: ['**', '!skip']\n";
    expect(starts(neg, push("refs/heads/skip"))).toBe(false);
    expect(starts(neg, push("refs/heads/other"))).toBe(true);
  });

  it("applies a pull request's types and base branches", () => {
    const pr = (
      action: string | undefined,
      ref = "main",
    ): CiTriggers.TriggerEvent => ({
      name: "pull_request",
      ref,
      action,
    });
    expect(starts("on: pull_request", pr("opened"))).toBe(true);
    expect(starts("on: pull_request", pr("closed"))).toBe(false);
    expect(starts("on:\n  pull_request:\n", pr("closed"))).toBe(false);
    expect(
      starts("on:\n  pull_request:\n    types: [closed]\n", pr("closed")),
    ).toBe(true);
    expect(
      starts(
        "on:\n  pull_request:\n    branches: [main]\n",
        pr("synchronize", "dev"),
      ),
    ).toBe(false);
  });

  it("counts what only the runner can judge as starting: paths filters, and a file it can't parse", () => {
    expect(
      starts("on:\n  push:\n    paths: ['docs/**']\n", push("refs/heads/main")),
    ).toBe(true);
    expect(starts("on: [push", push("refs/heads/main"))).toBe(true);
  });

  it("matches globs", () => {
    expect(CiTriggers.matches(["feature/*"], "feature/a")).toBe(true);
    expect(CiTriggers.matches(["feature/*"], "feature/a/b")).toBe(false);
    expect(CiTriggers.matches(["v[12]*"], "v2.x")).toBe(true);
    // `?` makes the character before it optional, as GitHub's patterns do.
    expect(CiTriggers.matches(["docs?"], "doc")).toBe(true);
    expect(CiTriggers.matches(["v[12].?"], "v2.x")).toBe(false);
    expect(CiTriggers.matches(["v1+"], "v111")).toBe(true);
  });
});
