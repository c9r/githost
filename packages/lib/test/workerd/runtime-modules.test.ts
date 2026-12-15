// src/runtime-modules.d.ts against workerd: what it declares `cloudflare:workers` to export is what
// the runtime hands an import of it, for the names githost uses.
import * as Workers from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("the runtime's modules", () => {
  it("cloudflare:workers has the classes and env githost imports", () => {
    expect(typeof Workers.DurableObject).toBe("function");
    expect(typeof Workers.WorkerEntrypoint).toBe("function");
    expect(typeof Workers.env).toBe("object");
  });
});
