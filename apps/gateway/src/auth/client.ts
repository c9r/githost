// Who a stranger is, for rate limits: the client address Cloudflare saw (CF-Connecting-IP). An IPv6
// client usually holds a whole /64 (one subscriber's prefix), so it counts as one client, as IPv4
// addresses count one by one; an IPv4-mapped IPv6 address is its IPv4 address.

/** The rate-limit key for a client address: an IPv4 address as is, an IPv6 address's /64 prefix. */
export function clientKey(ip: string): string {
  const v = ip.trim().toLowerCase();
  if (!v.includes(":")) return v;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v)?.[1];
  if (mapped !== undefined) return mapped;
  // Expand "::" to the zero groups it stands for, then keep the first four groups.
  const [head = "", tail] = v.split("::", 2);
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<string>(8 - left.length - right.length).fill("0"),
          ...right,
        ];
  const prefix = groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":");
  return `${prefix}::/64`;
}

/** The header the web UI's server side passes a page view's client address in (UiApi only: the public can't reach it). */
export const CLIENT_IP_HEADER = "x-githost-client-ip";
