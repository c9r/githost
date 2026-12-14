// The front of `pnpm acceptance:serve`: an HTTP server on $PORT, standing in for Cloudflare's
// edge in front of the gateway (`wrangler dev`, on an internal port). It receives each request
// body in full, then hands it to the gateway at once, with a Content-Length; responses stream
// through as they come.
//
// Why: workerd reads a request body in 4 KB reads. When the body is already there, it takes
// 286 MB in under a second, even with the machine loaded (load ~195). When the body trickles in
// as the client sends it, as git sends a push (chunked, ~8 KB writes), every read waits and is
// woken again: about a million wakeups per 286 MB push, each waiting for a CPU, so the same push
// took 8-50 s to read under load, and minutes at load 200. Measurements in the program
// repository, projects/push-perf/notebooks/measurements.md (2026-12-10).
//
// Unverified until a deploy: whether Cloudflare's edge hands a Worker the body whole is not
// documented (its "Full" request body buffering is described for origins), nor whether the
// deployed runtime pays this per-read cost; docs/selfhost/deploy.md, "Request bodies", and its
// post-deploy check. This front changes only how the local runtime receives a body, never what
// the gateway does with it.
//
// Bodies over SPOOL_AT bytes go to a file in the state directory, so memory stays bounded.
// `maxBody` is the request-body cap the edge enforces: with STRICT=1, production's (100 MB on
// Free and Pro, apps/gateway/src/limits.ts), refused here with 413 before the gateway runs, as
// Cloudflare refuses it before the Worker does; otherwise 4 GiB, only to keep the disk safe.
import http from "node:http";
import net from "node:net";
import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  rmSync,
} from "node:fs";
import type { WriteStream } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { env } from "./env.ts";

const SPOOL_AT = 8 << 20;
export const LOCAL_MAX_BODY = 4 * 1024 ** 3;
const READY_WAIT = 10 * 60_000;
// Hop-by-hop headers (RFC 9110 7.6.1) and those the front settles itself.
/** An error from reading a request body, with the status to answer it with. */
type ReceiveError = Error & { status?: number };
/** A request body, read in full: in memory (`buf`) or in a spool file (`file`); `done` removes the file. */
interface Body {
  size: number;
  buf?: Buffer | undefined;
  file?: string | undefined;
  done: () => void;
}
interface FrontOptions {
  port: number;
  upstream: () => number;
  ready?: Promise<unknown>;
  spoolDir: string;
  log?: (line: string) => void;
  maxBody?: number;
}

const HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "content-length",
]);

/**
 * Listen on 127.0.0.1:`port` and forward to 127.0.0.1:`upstream()` (a function: the gateway's
 * port is known only once wrangler is started). Resolves with the server once listening.
 */
export function startFront({
  port,
  upstream,
  ready = Promise.resolve(),
  spoolDir,
  log,
  maxBody = LOCAL_MAX_BODY,
}: FrontOptions): Promise<http.Server> {
  // Until the gateway is up, requests wait for it (up to READY_WAIT) instead of failing: a
  // client may start as soon as $PORT accepts connections, before serve prints "ready".
  let up = false;
  void ready.then(() => (up = true));
  const whenReady = () =>
    up
      ? Promise.resolve(true)
      : Promise.race([
          ready.then(() => true),
          new Promise<boolean>((r) =>
            setTimeout(() => r(false), READY_WAIT).unref(),
          ),
        ]);
  const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
  const server = http.createServer({ requestTimeout: 0 }, (req, res) => {
    const fail = (status: number, text: string) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(status, {
        "content-type": "text/plain",
        connection: "close",
      });
      res.end(text);
    };
    // A client that hangs up stops the upstream request, whenever it hangs up: while its body is
    // still arriving, while the gateway starts, or mid-response. Attached before any of those, so
    // a response never pipes into a closed socket and holds its upstream connection open.
    let up: http.ClientRequest | undefined;
    let gone = false;
    res.on("close", () => {
      if (res.writableFinished) return;
      gone = true;
      up?.destroy();
    });
    const path = ghLocalPath(req.url!);
    if (path === null) {
      refused(`${req.method} ${req.url}`);
      return fail(
        403,
        "this front proxies only github.localhost and api.github.localhost\n",
      );
    }
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers))
      if (!HOP.has(k)) headers[k] = v;
    const hasBody =
      req.headers["transfer-encoding"] !== undefined ||
      Number(req.headers["content-length"] ?? 0) > 0;
    if (Number(req.headers["content-length"] ?? 0) > maxBody)
      return fail(413, `request body exceeds ${maxBody} bytes\n`);
    receive(
      req,
      spoolDir,
      maxBody,
      (err, body) =>
        void (async () => {
          if (err !== null) return fail(err.status ?? 400, err.message + "\n");
          if (!(await whenReady()))
            return (body!.done(), fail(503, "gateway not up yet\n"));
          if (gone) return body!.done();
          if (hasBody) headers["content-length"] = String(body!.size);
          const u = http.request(
            {
              host: "127.0.0.1",
              port: upstream(),
              method: req.method,
              path,
              headers,
              agent,
            },
            (r) => {
              const out: http.OutgoingHttpHeaders = {};
              for (const [k, v] of Object.entries(r.headers))
                if (!HOP.has(k) || k === "content-length") out[k] = v;
              res.writeHead(r.statusCode!, r.statusMessage, out);
              r.pipe(res);
              r.on("error", () => res.destroy());
            },
          );
          up = u;
          u.on(
            "error",
            (e) => (
              body!.done(),
              fail(502, `gateway unavailable: ${e.message}\n`)
            ),
          );
          u.on("close", body!.done);
          if (!hasBody) {
            u.end();
            return;
          }
          if (body!.file !== undefined)
            createReadStream(body!.file, { highWaterMark: 1 << 20 })
              .on("error", () => u.destroy())
              .pipe(u);
          else u.end(body!.buf);
        })(),
    );
  });
  // WebSocket and other upgrades: a plain tunnel.
  server.on(
    "upgrade",
    (req, socket, head) =>
      void (async () => {
        const path = ghLocalPath(req.url!);
        if (path === null) {
          refused(`${req.method} ${req.url} (upgrade)`);
          socket.end(
            "HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
          );
          return;
        }
        if (!(await whenReady())) {
          socket.destroy();
          return;
        }
        const s = net.connect(upstream(), "127.0.0.1", () => {
          const lines = [`${req.method} ${path} HTTP/1.1`];
          for (let i = 0; i < req.rawHeaders.length; i += 2)
            lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
          s.write(lines.join("\r\n") + "\r\n\r\n");
          if (head.length > 0) s.write(head);
          s.pipe(socket).pipe(s);
        });
        s.on("error", () => socket.destroy());
        socket.on("error", () => s.destroy());
      })(),
  );
  // CONNECT (an https tunnel) is refused: gh reaches github.localhost over plain http, and the
  // front is no proxy to anywhere else.
  server.on("connect", (req, socket) => {
    refused(`CONNECT ${req.url}`);
    socket.end(
      "HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
    );
  });
  server.on("clientError", (_e, socket) => socket.destroy());
  // Node's 5 s default closes idle client sockets sooner than workerd did before the front:
  // a client that blocks its event loop (a synchronous `git` call between fetches) can't see the
  // close and reuses the socket, and its next request gets ECONNRESET. Keep them as long as
  // workerd-style servers do.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  return new Promise<http.Server>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      log?.(`front on 127.0.0.1:${port}`);
      resolve(server);
    });
  });
}

// gh's local instance. GitHub's CLI treats the host name `github.localhost` as a development
// GitHub: with GH_HOST=github.localhost it sends REST to http://api.github.localhost/ (at the
// root) and GraphQL to http://api.github.localhost/graphql, and git to
// http://github.localhost/<owner>/<repo>.git. With HTTP_PROXY pointing at this front (Go and git
// proxy *.localhost names other than `localhost` itself), those arrive here in absolute form,
// and become the paths production serves:
//   http://api.github.localhost/graphql…  → /api/graphql…
//   http://api.github.localhost/<path>    → /api/v3/<path>
//   http://github.localhost/<path>        → /<path>
// This is only a path rewrite to the same gateway. Production has no front: there, gh runs with
// GH_HOST=<host> and reaches https://<host>/api/v3 and https://<host>/api/graphql, which the
// Worker serves directly; nothing in the gateway knows about this mapping. Absolute-form
// requests for any other host are refused (403) and never forwarded: the front is not an open
// proxy. docs/api/gh.md, "gh".
const GH_LOCAL = "github.localhost";

// GITHOST_FRONT_REFUSED_LOG=<file>: every refused proxy request (another host, CONNECT) is appended
// there as a line, so a test (tests/gh) can fail on any attempt to reach beyond the host.
function refused(what: string) {
  const file = env("GITHOST_FRONT_REFUSED_LOG");
  if (file !== undefined)
    try {
      appendFileSync(file, `${what}\n`);
    } catch {}
}

/** The origin-form path for `url`: itself unless absolute-form; null to refuse. */
export function ghLocalPath(url: string): string | null {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (
    u.protocol !== "http:" ||
    u.username !== "" ||
    u.password !== "" ||
    (u.port !== "" && u.port !== "80")
  )
    return null;
  const rest = u.pathname + u.search;
  if (u.hostname === GH_LOCAL) return rest;
  if (u.hostname !== `api.${GH_LOCAL}`) return null;
  if (u.pathname === "/graphql" || u.pathname.startsWith("/graphql/"))
    return `/api${rest}`;
  return `/api/v3${rest === "/" ? "" : rest}`;
}

/** Read a request body in full: in memory up to SPOOL_AT, then into a file. */
function receive(
  req: http.IncomingMessage,
  spoolDir: string,
  maxBody: number,
  cb: (err: ReceiveError | null, body?: Body) => void,
) {
  let parts: Buffer[] = [];
  let size = 0;
  let file: string | undefined;
  let sink: WriteStream | undefined;
  let failed = false;
  const done = () => {
    if (file !== undefined) rmSync(file, { force: true });
  };
  const fail = (e: ReceiveError) => {
    if (failed) return;
    failed = true;
    sink?.destroy();
    done();
    cb(e);
  };
  req.on("data", (d: Buffer) => {
    if (failed) return;
    size += d.length;
    if (size > maxBody) {
      req.pause();
      return fail(
        Object.assign(new Error(`request body exceeds ${maxBody} bytes`), {
          status: 413,
        }),
      );
    }
    if (sink === undefined && size > SPOOL_AT) {
      file = join(spoolDir, `body-${randomBytes(8).toString("hex")}`);
      sink = createWriteStream(file);
      sink.on("error", (e) => fail(Object.assign(e, { status: 507 })));
      for (const p of parts) sink.write(p);
      parts = [];
    }
    if (sink !== undefined) {
      if (!sink.write(d)) {
        req.pause();
        sink.once("drain", () => req.resume());
      }
    } else parts.push(d);
  });
  req.on("error", (e) => fail(e));
  req.on("close", () =>
    req.complete ? null : fail(new Error("request aborted")),
  );
  req.on("end", () => {
    if (failed) return;
    if (sink === undefined)
      return cb(null, { size, buf: Buffer.concat(parts, size), done });
    sink.end(() => (failed ? null : cb(null, { size, file, done })));
  });
}
