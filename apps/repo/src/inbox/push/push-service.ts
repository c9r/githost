// May the Inbox post to this endpoint? (the gateway's push/channel.ts pushServiceAllowed and
// push/webpush.ts endpointAllowed). The Inbox is what posts to a subscription's endpoint, so the
// allowlist is its own SSRF guard: a browser vendor's push service over https, or an origin the
// operator names in PUSH_ORIGINS (http only for a loopback stand-in).

/** The browser vendors' push services. */
const PUSH_SERVICES: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)push\.apple\.com$/,
  /(^|\.)notify\.windows\.com$/,
];

function urlOf(endpoint: string): URL | undefined {
  try {
    return new URL(endpoint);
  } catch {
    return undefined;
  }
}

/** https, no credentials in the URL; http only for a loopback stand-in when `loopback`. */
function endpointAllowed(endpoint: string, loopback: boolean): boolean {
  const u = urlOf(endpoint);
  if (u === undefined || u.username !== "" || u.password !== "") return false;
  if (u.protocol === "https:") return true;
  return (
    loopback &&
    u.protocol === "http:" &&
    (u.hostname === "127.0.0.1" || u.hostname === "localhost")
  );
}

/** A vendor's push service over https, or an origin `pushOrigins` (comma-separated) names. */
function pushServiceAllowed(
  pushOrigins: string | undefined,
  endpoint: string,
): boolean {
  const u = urlOf(endpoint);
  if (u === undefined) return false;
  const extra = (pushOrigins ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (extra.includes(u.origin)) return endpointAllowed(endpoint, true);
  return (
    endpointAllowed(endpoint, false) &&
    PUSH_SERVICES.some((re) => re.test(u.hostname))
  );
}

export { endpointAllowed, pushServiceAllowed };
