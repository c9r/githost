import { describe, expect, it } from "vitest";
import { withinAnonLimit } from "../src/auth/client";

// The anonymous per-address limit fails closed on configuration and open on outage: an instance
// without the AnonLimiter binding refuses strangers, while a limiter call that fails lets one through.
describe("withinAnonLimit", () => {
  it("refuses without the binding, rather than serving unlimited", async () => {
    expect(await withinAnonLimit({}, "ip:203.0.113.7")).toBe(false);
  });
  it("is the binding's answer, under the key it was given", async () => {
    const keys: string[] = [];
    const limiter = (success: boolean) => ({
      limit: (o: { key: string }) => {
        keys.push(o.key);
        return Promise.resolve({ success });
      },
    });
    expect(await withinAnonLimit({ AnonLimiter: limiter(true) }, "a")).toBe(
      true,
    );
    expect(await withinAnonLimit({ AnonLimiter: limiter(false) }, "b")).toBe(
      false,
    );
    expect(keys).toEqual(["a", "b"]);
  });
  it("lets the request through when the limiter call fails", async () => {
    const failing = {
      limit: () => Promise.reject(new Error("limiter unavailable")),
    };
    expect(await withinAnonLimit({ AnonLimiter: failing }, "c")).toBe(true);
  });
});
