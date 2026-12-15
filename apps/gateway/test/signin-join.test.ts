// SIGNIN_JOIN: an operator opens sign-up (githost.ai), and it takes effect only once the claim
// has made the first administrator; an administrator's own policy always wins.
import { describe, expect, it } from "vitest";
import { settingsFrom } from "../src/signin/signin-ops";

const stored =
  (rows: Record<string, unknown>) =>
  (k: string): unknown =>
    rows[k];
const claimed = { claimed: { login: "owner", at: 1 } };

describe("SIGNIN_JOIN", () => {
  it("unset: invite only, claimed or not", () => {
    expect(settingsFrom(stored({})).join).toBe("invite");
    expect(settingsFrom(stored(claimed)).join).toBe("invite");
    expect(settingsFrom(stored(claimed)).verifiedEmail).toBe(false);
  });

  it("open: still invite only until the instance is claimed", () => {
    const s = settingsFrom(stored({}), "open");
    expect(s.join).toBe("invite");
    expect(s.verifiedEmail).toBe(false);
  });

  it("open, once claimed: open, with a verified email asked for", () => {
    const s = settingsFrom(stored(claimed), "open");
    expect(s.join).toBe("open");
    expect(s.verifiedEmail).toBe(true);
  });

  it("an administrator's policy wins over it", () => {
    expect(
      settingsFrom(stored({ ...claimed, join: "invite" }), "open").join,
    ).toBe("invite");
    const s = settingsFrom(
      stored({ ...claimed, join: "open", verifiedEmail: false }),
      "open",
    );
    expect(s.join).toBe("open");
    expect(s.verifiedEmail).toBe(false);
  });

  it("anything but open changes nothing", () => {
    expect(settingsFrom(stored(claimed), "domains").join).toBe("invite");
  });
});
