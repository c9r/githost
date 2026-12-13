// MODEL.md §3: a token stops working at the instant it expires, and at once when revoked.
// The clock is injected here; tests/api/tokens.ts checks the same end to end with margins.
import { describe, expect, it } from "vitest";
import { tokenLive } from "../src/accounts/account";

describe("tokenLive", () => {
  const exp = 1_765_000_000_000;
  it("is live up to the millisecond before expiry, and not from the expiry instant on", () => {
    expect(tokenLive({ revoked_at: null, expires_at: exp }, exp - 1)).toBe(
      true,
    );
    expect(tokenLive({ revoked_at: null, expires_at: exp }, exp)).toBe(false);
    expect(tokenLive({ revoked_at: null, expires_at: exp }, exp + 1)).toBe(
      false,
    );
  });
  it("never expires without an expiry; a revoked token is dead whatever its expiry", () => {
    expect(
      tokenLive(
        { revoked_at: null, expires_at: null },
        Number.MAX_SAFE_INTEGER,
      ),
    ).toBe(true);
    expect(
      tokenLive({ revoked_at: exp - 10, expires_at: null }, exp - 20),
    ).toBe(false);
    expect(tokenLive({ revoked_at: exp, expires_at: exp + 1e9 }, exp)).toBe(
      false,
    );
  });
});
