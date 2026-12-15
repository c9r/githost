// The anonymous limit's address key (src/client-ip.ts): IPv4 whole, IPv6 by its /64, one key for
// every way of writing one /64.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UNKNOWN_ADDRESS_KEY, addressKey } from "../src/client-ip.ts";

void describe("addressKey", () => {
  void it("keys an IPv4 address whole", () => {
    assert.equal(addressKey("203.0.113.7"), "anon:203.0.113.7");
    assert.notEqual(addressKey("203.0.113.7"), addressKey("203.0.113.8"));
  });

  void it("keys an IPv6 address by its /64", () => {
    assert.equal(addressKey("2001:db8:1:2:3:4:5:6"), "anon:2001:db8:1:2::/64");
    assert.equal(
      addressKey("2001:db8:1:2:ffff:ffff:ffff:ffff"),
      "anon:2001:db8:1:2::/64",
    );
    assert.notEqual(
      addressKey("2001:db8:1:2::1"),
      addressKey("2001:db8:1:3::1"),
    );
  });

  void it("gives one key for every way of writing one /64", () => {
    const want = "anon:2001:db8:1:2::/64";
    for (const ip of [
      "2001:DB8:0001:0002::9",
      "2001:db8:1:2::",
      "2001:0db8:0001:0002:0000:0000:0000:0001",
      "2001:db8:1:2:0:0:0:1",
    ])
      assert.equal(addressKey(ip), want, ip);
  });

  void it("expands `::` wherever it falls in the first four groups", () => {
    assert.equal(addressKey("2001:db8::1"), "anon:2001:db8:0:0::/64");
    assert.equal(addressKey("::1"), "anon:0:0:0:0::/64");
    assert.equal(addressKey("::"), "anon:0:0:0:0::/64");
    assert.equal(addressKey("fe80::1:2:3:4"), "anon:fe80:0:0:0::/64");
  });

  void it("doesn't throw on an address with too many groups", () => {
    assert.equal(addressKey("1:2:3:4:5:6:7::8:9"), "anon:1:2:3:4::/64");
  });

  void it("keys a missing address as unknown", () => {
    assert.equal(addressKey(null), UNKNOWN_ADDRESS_KEY);
    assert.equal(addressKey(""), UNKNOWN_ADDRESS_KEY);
  });
});
