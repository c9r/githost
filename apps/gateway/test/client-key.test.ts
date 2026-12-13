import { describe, expect, it } from "vitest";
import { clientKey } from "../src/auth/client";

describe("clientKey: who a stranger is, for rate limits", () => {
  it("an IPv4 address is itself", () => {
    expect(clientKey("203.0.113.7")).toBe("203.0.113.7");
  });
  it("an IPv6 address is its /64, however it's written", () => {
    const k = "2001:db8:85a3:8d3::/64";
    expect(clientKey("2001:db8:85a3:8d3:1319:8a2e:370:7348")).toBe(k);
    expect(clientKey("2001:0db8:85a3:08d3::1")).toBe(k);
    expect(clientKey("2001:DB8:85A3:8D3:FFFF::")).toBe(k);
    expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clientKey("::1")).toBe("0:0:0:0::/64");
  });
  it("two addresses of one /64 are one client; of two /64s, two", () => {
    expect(clientKey("2001:db8:1:2::a")).toBe(
      clientKey("2001:db8:1:2:ffff::b"),
    );
    expect(clientKey("2001:db8:1:2::a")).not.toBe(clientKey("2001:db8:1:3::a"));
  });
  it("an IPv4-mapped IPv6 address is its IPv4 address", () => {
    expect(clientKey("::ffff:198.51.100.4")).toBe("198.51.100.4");
  });
});
