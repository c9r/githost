# Patches to dependencies

pnpm applies these on install (`patchedDependencies` in pnpm-workspace.yaml). Each one is pinned
to an exact version, so an upgrade that the patch no longer fits fails the install rather than
dropping the patch silently. When you upgrade, check whether upstream has fixed the cause, and
drop the patch if it has.

## wrangler@4.171.1: the dev proxy doesn't log each request, and serve runs without the inspector

**What it changes:** `wrangler dev`'s ProxyWorker gets `logRequests: false` (in
`ProxyController.createProxyWorker`). That's the same setting wrangler already gives the user
worker's Miniflare.

**Why:**

- Miniflare's `logRequests` defaults to true, and wrangler doesn't set it for its proxy. So the
  proxy's entry worker (`maybeLogRequest` in miniflare's core/entry.worker.js) POSTs a
  `[wrangler:info] GET … 200` line to Node's loopback server on every request, inside `waitUntil`,
  and never reads or cancels the response body.
- Each of those calls is a loopback connection from workerd to Node. They grow with requests in
  flight.
- Under a long suite (the api collab audit), the serve held about 24,000 connections, and about 4,000
  were in CLOSE_WAIT on workerd's side. That exhausted the machine's loopback ports, and requests
  failed with workerd's "Network connection lost".
- Nothing in githost reads those request lines. The gateway's own console output is unaffected.

**And the inspector, when serve asks:** with `GITHOST_WRANGLER_NO_INSPECTOR=1` (scripts/serve.ts
sets it), `resolveInspectorConfig` returns false, as it does for the API's `dev.inspector: false`.
Wrangler's CLI has no switch for it.

- Without the patch, the inspector's proxy worker forwards every `Runtime.consoleAPICalled` to the
  ProxyController as a `debug-log` message. That's one POST to Node's loopback server per console
  line the gateway writes: 5,422 in the first 150 s of the collab shard.
- The gateway's console output reaches serve.log without the inspector: wrangler reads workerd's
  structured logs, not devtools.
- A wrangler run by hand keeps its devtools.

**Measured** on one serve, with /healthz at 64 concurrent requests: 1,852 request lines and 713
sockets before; none and 527 after. tests/serve/run.ts, check 7, holds both: connections stay flat,
and no request lines appear.

**Upstream, checked on 2026-12-14:** wrangler 4.173.1 still leaves the proxy's `logRequests` at its
default, and miniflare 5.20261208.1's `maybeLogRequest` still doesn't consume the body. Drop the
first part when either changes: wrangler sets `logRequests: false` for the proxy, or miniflare
cancels that body. Drop the second when wrangler's CLI can turn the inspector off, or its proxy stops
forwarding console lines; serve then uses that switch. Check 7 must still hold without them.
