import { describe, expect, it } from "vitest";
import { pathGate } from "../src/repo/path-gate.ts";

const HOOKS = ".githost/register.ts";

describe("pathGate", () => {
  it("lets an unrestricted writer change any file, the hooks among them", () => {
    const gate = pathGate([]);
    expect(gate.limited).toBe(false);
    expect(gate.check([HOOKS, "README.md"], true)).toEqual({ ok: true });
    expect(gate.check([], false)).toEqual({ ok: true });
  });

  it("holds the hooks to a limit as it does any file", () => {
    const gate = pathGate([{ source: "this token", paths: ["docs/"] }]);
    expect(gate.limited).toBe(true);
    expect(gate.check([HOOKS], true)).toMatchObject({
      ok: false,
      path: HOOKS,
      source: "this token",
    });
  });
});
