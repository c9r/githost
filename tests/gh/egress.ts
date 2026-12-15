// The proxy gh and git are given (HTTP_PROXY, HTTPS_PROXY): the suite's own, so it can see every
// attempt to reach beyond the host. Absolute-form requests for the host's names (gh's local hosts,
// github.localhost and api.github.localhost, and the host itself at 127.0.0.1:$PORT, which the
// gateway's own URLs name) go on to serve unchanged, where scripts/gh-local.ts routes gh's hosts.
// Anything else, another host or a CONNECT tunnel, is refused with 403, never forwarded, and
// recorded: tests/gh fails on any. Serve has no proxy of its own (Miniflare binds $PORT itself),
// so the record has to be taken on this side.
//
// It runs as a process of its own (this file, run by Node), never in the suite's: the suite runs git
// with execFileSync, which blocks its event loop, and a proxy there would never answer git's push.
// The child stays in the suite's process group, so stopping the suite stops it too.
import { type ChildProcess, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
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
  close(): void;
}

/** The proxy, in this process: on a free loopback port, forwarding the host's names to
 * 127.0.0.1:`port`, each refusal appended to `log` as a line. Resolves to its own port. */
async function serveEgress(port: number, log: string): Promise<number> {
  const allowed = new Set([
    "github.localhost",
    "api.github.localhost",
    `127.0.0.1:${port}`,
  ]);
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
      appendFileSync(log, `${req.method} ${target}\n`);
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
    appendFileSync(log, `CONNECT ${req.url ?? ""}\n`);
    socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return (server.address() as AddressInfo).port;
}

/** Start the proxy in a child process, recording refusals in `log`; resolves once it listens. */
export async function startEgress(port: number, log: string): Promise<Egress> {
  writeFileSync(log, "");
  const child: ChildProcess = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), String(port), log],
    // Its stdin is a pipe from this process: when this process is gone, however it went, the pipe
    // closes and the proxy exits, so it never outlives the suite.
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const own = await new Promise<number>((resolve, reject) => {
    child.once("exit", (code) =>
      reject(new Error(`the egress proxy exited (${code}) before listening`)),
    );
    createInterface({ input: child.stdout! }).once("line", (l) =>
      resolve(Number(l)),
    );
  });
  return {
    url: `http://127.0.0.1:${own}`,
    refused: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((l) => l !== "")
        : [],
    clear: () => writeFileSync(log, ""),
    close: () => {
      child.kill("SIGTERM");
    },
  };
}

// Run as a process: `node tests/gh/egress.ts <serve port> <refused log>`; prints its own port.
if (import.meta.main) {
  const [port, log] = process.argv.slice(2);
  if (port === undefined || log === undefined)
    throw new Error(
      "usage: node tests/gh/egress.ts <serve port> <refused log>",
    );
  console.log(await serveEgress(Number(port), log));
  process.stdin.on("end", () => process.exit(0));
  process.stdin.resume();
}
