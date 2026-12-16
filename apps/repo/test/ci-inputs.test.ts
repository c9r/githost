import { describe, expect, it } from "vitest";
import * as CiInputs from "../src/ci/ci-inputs.ts";

describe("CiInputs", () => {
  it("says what running a workflow by hand asks for, and that others can't be", () => {
    const of = CiInputs.dispatchInputsOf;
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
});
