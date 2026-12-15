// A client's address as the fronts' anonymous limit counts it (platform-lead's shed rule: a
// request whose credential hasn't verified is charged to its address). IPv4 counts whole; IPv6
// counts by its /64, since one subscriber is routinely handed a whole /64 and would otherwise get
// 2^64 buckets. Every front keys the one AnonLimiter namespace this way, so an address is counted
// once across them. Pure, with no imports, so a front's server half or a page can use it.

/** The key for an address that wasn't given (no CF-Connecting-IP). */
const UNKNOWN_ADDRESS_KEY = "anon:unknown";

/**
 * `ip` (CF-Connecting-IP, or null) as the anonymous limit's key: `anon:<IPv4>`, or
 * `anon:<first four groups>::/64` for IPv6, lower case and without leading zeros, so each way of
 * writing one /64 gives the same key.
 */
function addressKey(ip: string | null): string {
  if (ip === null || ip === "") return UNKNOWN_ADDRESS_KEY;
  if (!ip.includes(":")) return "anon:" + ip;
  // Expand `::` so the first four groups are the /64.
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const h = head === "" ? [] : head.split(":");
  const t = tail === "" ? [] : tail.split(":");
  const zeros = Math.max(0, 8 - h.length - t.length);
  const groups = ip.includes("::")
    ? [...h, ...Array<string>(zeros).fill("0"), ...t]
    : h;
  return (
    "anon:" +
    groups
      .slice(0, 4)
      .map((g) => g.replace(/^0+(?=.)/, ""))
      .join(":") +
    "::/64"
  );
}

export { UNKNOWN_ADDRESS_KEY, addressKey };
