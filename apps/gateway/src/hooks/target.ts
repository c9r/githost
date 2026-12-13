// Where a webhook may deliver. A hook's URL is anyone's to set (a repository admin's), and the
// delivery log shows the response, so a hook aimed inside the operator's network would read it.
// Refused by default on every instance: loopback, private, link-local and other non-public
// address literals, and names that only mean something locally. An operator whose hooks must
// reach a private network (an internal CI server) sets WEBHOOK_PRIVATE_TARGETS=allow.
//
// Checked when a hook is saved and again before each delivery (the URL may have been saved
// before this check, or the setting changed). On Cloudflare, fetch() can't reach private
// addresses at all; where the gateway runs as a process (wrangler dev, serve) it can, and a name
// that resolves to a private address isn't caught here: put such a host behind an egress filter.

import type { Env } from "../env";

/** Why `url` isn't a target a webhook may deliver to, or null. */
export function hookTargetRefusal(
  url: URL,
  env: Pick<Env, "WEBHOOK_PRIVATE_TARGETS">,
): string | null {
  return targetRefusal(url, env.WEBHOOK_PRIVATE_TARGETS === "allow");
}

/** Why `url` isn't a public http(s) target, or null; `allowPrivate` lets private addresses through. */
export function targetRefusal(url: URL, allowPrivate: boolean): string | null {
  if (url.protocol !== "http:" && url.protocol !== "https:")
    return "must be http or https";
  if (allowPrivate) return null;
  // WHATWG URL parsing has already turned decimal, octal and hex IPv4 forms into dotted quads,
  // and lowercased the host; IPv6 literals keep their brackets.
  const host = url.hostname.replace(/\.$/, "");
  if (host.startsWith("["))
    return ipv6Private(host.slice(1, -1)) ? "is not a public address" : null;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4 !== null) {
    const [, a, b, c] = v4;
    // The pattern captures all four; were one missing, refuse (fail closed).
    if (a === undefined || b === undefined || c === undefined)
      return "is not a public address";
    return ipv4Private(Number(a), Number(b), Number(c))
      ? "is not a public address"
      : null;
  }
  if (!host.includes(".")) return "must be a fully qualified name";
  if (/(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/.test(host))
    return "is not a public name";
  return null;
}

function ipv4Private(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 || // this network, private, loopback, multicast and reserved
    (a === 100 && b >= 64 && b < 128) || // shared address space (CGNAT)
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol assignments, TEST-NET-1
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) // TEST-NET-2, -3
  );
}

/** Non-public IPv6, from the URL parser's canonical form (lowercase, `::` compressed). */
function ipv6Private(h: string): boolean {
  if (h === "::" || h === "::1") return true;
  // IPv4-mapped and -translated (::ffff:a.b.c.d is shown as ::ffff:XXXX:XXXX), NAT64, 6to4:
  // each can carry a private IPv4 address, and none is a webhook receiver's normal address.
  if (
    h.startsWith("::ffff:") ||
    h.startsWith("64:ff9b:") ||
    h.startsWith("2002:")
  )
    return true;
  const head = h.split(":")[0];
  const first = parseInt(head === undefined || head === "" ? "0" : head, 16);
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xff00) === 0xff00 || // multicast
    h.startsWith("::") || // the rest of ::/8 (deprecated compatible forms)
    first === 0x100 || // discard-only 100::/64
    (first === 0x2001 && h.startsWith("2001:db8:")) // documentation
  );
}
