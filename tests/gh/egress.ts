// The proxy gh and git are given (HTTP_PROXY, HTTPS_PROXY): the suite's own, so it can see every
// attempt to reach beyond the host. Absolute-form requests for the host's names (gh's local hosts,
// github.localhost and api.github.localhost, and the host itself at 127.0.0.1:$PORT, which the
// gateway's own URLs name) go on to serve unchanged, where scripts/gh-local.ts routes gh's hosts.
// Anything else, another host or a CONNECT tunnel, is refused with 403, never forwarded, and
// recorded: tests/gh fails on any. Serve has no proxy of its own (Miniflare binds $PORT itself),
// so the record has to be taken on this side.
import http from "node:http";
import type { AddressInfo } from "node:net";

/** Hop-by-hop headers, which a proxy doesn't pass on (RFC 9110 §7.6.1). */
const HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
]);

export interface Egress {
  /** The proxy's URL, for HTTP_PROXY and HTTPS_PROXY. */
  url: string;
  /** What was refused since the last `clear()`, one line each: `METHOD target`. */
  refused(): string[];
  clear(): void;
  close(): Promise<void>;
}

/** Start the proxy on a free loopback port, forwarding the host's names to 127.0.0.1:`port`. */
export async function startEgress(port: number): Promise<Egress> {
  const allowed = new Set([
    "github.localhost",
    "api.github.localhost",
    `127.0.0.1:${port}`,
  ]);
  let refused: string[] = [];
  const server = http.createServer((req, res) => {
    const target = req.url ?? "";
    let host: string | undefined;
    try {
      const u = new URL(target);
      host = u.protocol === "http:" ? u.host : undefined;
    } catch {
      host = undefined;
    }
    if (host === undefined || !allowed.has(host)) {
      refused.push(`${req.method} ${target}`);
      res.writeHead(403, { "content-type": "text/plain", connection: "close" });
      res.end("this proxy forwards only the host's own names\n");
      return;
    }
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers))
      if (!HOP.has(k)) headers[k] = v;
    // The absolute form goes on as it came: workerd takes the URL whole, and gh-local routes by host.
    const up = http.request(
      { host: "127.0.0.1", port, method: req.method, path: target, headers },
      (r) => {
        const out: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(r.headers))
          if (!HOP.has(k)) out[k] = v;
        res.writeHead(r.statusCode ?? 502, out);
        r.pipe(res);
      },
    );
    up.on("error", (e) => {
      if (!res.headersSent)
        res.writeHead(502, { "content-type": "text/plain" });
      res.end(`upstream: ${e.message}\n`);
    });
    res.on("close", () => {
      if (!res.writableFinished) up.destroy();
    });
    req.pipe(up);
  });
  // CONNECT (an https tunnel) is refused: gh reaches its local hosts over plain http.
  server.on("connect", (req, socket) => {
    refused.push(`CONNECT ${req.url ?? ""}`);
    socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port: own } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${own}`,
    refused: () => [...refused],
    clear: () => {
      refused = [];
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
