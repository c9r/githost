// The browsers in an agent's container, on loopback (program projects/runner/notebooks/kit.md):
//
//   ws://127.0.0.1:7700/chromium   Chrome DevTools: a fresh headless Chrome for each connection, ended
//                                  when it closes. Any Playwright drives it (`chromium.connectOverCDP`),
//                                  as does Puppeteer: DevTools doesn't care about the client's version.
//   ws://127.0.0.1:7701/           Playwright's own server (`playwright run-server`), at the version
//                                  this image carries: a browser per connection, chosen by the
//                                  client (`chromium.connect`, and `webkit.connect` where the image has WebKit). Its protocol changes
//                                  between minor versions, so the client must be at
//                                  $GITHOST_PLAYWRIGHT_VERSION. A browser the image doesn't have
//                                  (WebKit, on the standard image) is refused at the door with
//                                  what to do instead, so an agent isn't sent to install it.
//
// githostd starts this in a container and starts it again if it ends (main.rs); a session finds the
// addresses as GITHOST_BROWSER, GITHOST_PLAYWRIGHT and GITHOST_PLAYWRIGHT_VERSION. Nothing here is a
// secret: the container is the agent's own, so loopback is the boundary.
//
// It imports nothing but Node's own: the DevTools side is a byte pipe after Chrome's own handshake.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOST = "127.0.0.1";
const CDP_PORT = Number(process.env.GITHOST_BROWSER_PORT ?? "7700");
const PLAYWRIGHT_PORT = Number(process.env.GITHOST_PLAYWRIGHT_PORT ?? "7701");
/** Where Playwright's own server listens, behind PLAYWRIGHT_PORT's door. */
const PLAYWRIGHT_INNER_PORT = Number(
  process.env.GITHOST_PLAYWRIGHT_INNER_PORT ?? "7711",
);
/** Playwright's package, with its browsers under PLAYWRIGHT_BROWSERS_PATH (the Dockerfile's). */
const PLAYWRIGHT =
  process.env.GITHOST_PLAYWRIGHT_CLI ??
  "/opt/githost/browsers/node_modules/playwright-core/cli.js";
/** How long Chrome has to say where it listens. */
const LAUNCH_MS = 30_000;
/** Most Chromes at once: each is a few hundred MB, and the agent's own work shares the memory. */
const MAX_CHROMES = Number(process.env.GITHOST_BROWSER_MAX ?? "8");

/** The browsers Playwright installed (`install --list`): each one's folder, by its name there. */
async function installed(): Promise<Map<string, string>> {
  const child = spawn(process.execPath, [PLAYWRIGHT, "install", "--list"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
  await new Promise((done) => child.on("close", done));
  const found = new Map<string, string>();
  for (const line of out.split("\n")) {
    const dir = line.trim();
    const m = /\/([a-z_]+)-\d+$/.exec(dir);
    if (m !== null) found.set(m[1]!, dir);
  }
  return found;
}

/** The headless Chrome Playwright installed (chromium-headless-shell). */
function chromePath(browsers: Map<string, string>): string {
  if (process.env.GITHOST_CHROME !== undefined)
    return process.env.GITHOST_CHROME;
  const dir = browsers.get("chromium_headless_shell");
  if (dir === undefined)
    throw new Error(
      "no chromium-headless-shell installed; Playwright has: " +
        [...browsers.keys()].join(", "),
    );
  const arch = process.arch === "arm64" ? "linux-arm64" : "linux64";
  return join(dir, "chrome-headless-shell-" + arch, "chrome-headless-shell");
}

/**
 * Why Playwright's server can't give this connection the browser it asks for, or null if it can.
 * The client names the browser in `x-playwright-browser` (or `?browser=`); Chrome is the headless
 * shell, and every other browser is installed under its own name.
 */
export function missingBrowser(
  req: IncomingMessage,
  has: ReadonlySet<string>,
): string | null {
  const header = req.headers["x-playwright-browser"];
  const browser =
    (Array.isArray(header) ? header[0] : header) ??
    new URL(req.url ?? "/", "http://x").searchParams.get("browser") ??
    "chromium";
  if (browser === "chromium" || has.has(browser)) return null;
  if (browser === "webkit")
    return (
      "WebKit isn't in this container: it's on githost's `web` image. Start the agent with " +
      'image "web" (start_agent\'s `image`); installing it here would be lost at the next start.\n'
    );
  return `${browser} isn't in this container; it has chromium${[...has].map((b) => ", " + b).join("")}.\n`;
}

/** A Chrome of its own, and the DevTools address it printed; ended, with its profile, by `end`. */
async function launchChrome(
  chrome: string,
): Promise<{ port: number; path: string; end: () => void }> {
  const profile = mkdtempSync(join(tmpdir(), "githost-chrome-"));
  const child: ChildProcess = spawn(
    chrome,
    [
      "--headless",
      // The container is the boundary, and Chrome's own sandbox needs namespaces a container lacks.
      "--no-sandbox",
      "--remote-debugging-port=0",
      "--remote-debugging-address=" + HOST,
      "--user-data-dir=" + profile,
      "--no-first-run",
      "--no-default-browser-check",
      // A container's /dev/shm is small; Chrome falls back to /tmp without it.
      "--disable-dev-shm-usage",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  child.once("exit", () => rmSync(profile, { recursive: true, force: true }));
  const end = (): void => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  };
  return new Promise((resolve, reject) => {
    let said = "";
    const timer = setTimeout(
      () =>
        fail(
          new Error(
            "Chrome didn't start in " +
              String(LAUNCH_MS / 1000) +
              "s:\n" +
              said,
          ),
        ),
      LAUNCH_MS,
    );
    const fail = (e: Error): void => {
      clearTimeout(timer);
      end();
      reject(e);
    };
    child.on("error", fail);
    child.on("close", (code) =>
      fail(
        new Error(
          "Chrome ended (" + String(code) + ") before it listened:\n" + said,
        ),
      ),
    );
    child.stderr!.setEncoding("utf8").on("data", (d: string) => {
      said += d;
      const m =
        /DevTools listening on ws:\/\/[^:]+:(\d+)(\/devtools\/browser\/[^\s]+)/.exec(
          said,
        );
      if (m !== null) {
        clearTimeout(timer);
        child.removeAllListeners("close");
        resolve({ port: Number(m[1]), path: m[2]!, end });
      }
    });
  });
}

/** The upgrade request as Chrome should see it: its path, and its own Host. */
function forwarded(req: IncomingMessage, port: number, path: string): string {
  const lines = [`GET ${path} HTTP/1.1`];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!;
    if (name.toLowerCase() === "host") continue;
    lines.push(`${name}: ${req.rawHeaders[i + 1]!}`);
  }
  lines.push(`Host: ${HOST}:${String(port)}`);
  return lines.join("\r\n") + "\r\n\r\n";
}

function refuse(socket: Socket, status: string, why: string): void {
  socket.end(
    `HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${String(Buffer.byteLength(why))}\r\nConnection: close\r\n\r\n${why}`,
  );
}

/** Resolves once something takes connections on `port`; Playwright's server takes a second or two. */
async function listening(port: number): Promise<void> {
  for (const start = Date.now(); Date.now() - start < LAUNCH_MS;) {
    const ok = await new Promise<boolean>((done) => {
      const s = connect(port, HOST, () => {
        s.destroy();
        done(true);
      });
      s.on("error", () => done(false));
    });
    if (ok) return;
    await new Promise((wait) => setTimeout(wait, 100));
  }
  throw new Error(
    `Playwright's server didn't listen on ${String(port)} in ${String(LAUNCH_MS / 1000)}s`,
  );
}

async function main(): Promise<void> {
  const browsers = await installed();
  const chrome = chromePath(browsers);
  const has = new Set(
    [...browsers.keys()].filter(
      (b) => !b.startsWith("chromium") && b !== "ffmpeg",
    ),
  );
  let live = 0;
  const server = createServer((_req, res) => {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end(
      "githost's browsers: connect to ws://" +
        HOST +
        ":" +
        String(CDP_PORT) +
        "/chromium with DevTools (connectOverCDP)\n",
    );
  });
  server.on("upgrade", (req: IncomingMessage, client: Socket, head: Buffer) => {
    if (new URL(req.url ?? "/", "http://x").pathname !== "/chromium")
      return refuse(client, "404 Not Found", "connect to /chromium\n");
    if (live >= MAX_CHROMES)
      return refuse(
        client,
        "503 Service Unavailable",
        `${String(live)} Chromes are running, the most at once; close one\n`,
      );
    live++;
    let done = false;
    let end = (): void => {};
    const close = (): void => {
      if (done) return;
      done = true;
      live--;
      end();
      client.destroy();
    };
    client.on("close", close).on("error", close);
    launchChrome(chrome).then(
      (c) => {
        end = c.end;
        if (done) return c.end();
        const upstream = connect(c.port, HOST, () => {
          upstream.write(forwarded(req, c.port, c.path));
          if (head.length > 0) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on("close", close).on("error", close);
      },
      (e: unknown) => {
        live--;
        done = true;
        console.error("githost browsers:", e);
        refuse(client, "502 Bad Gateway", String(e) + "\n");
      },
    );
  });
  server.listen(CDP_PORT, HOST, () =>
    console.error(
      `githost browsers: DevTools at ws://${HOST}:${String(CDP_PORT)}/chromium`,
    ),
  );

  // Playwright's own server, behind a door on PLAYWRIGHT_PORT that refuses a browser this image
  // lacks; if the server ends, so does this, and githostd starts both again.
  const pw = spawn(
    process.execPath,
    [
      PLAYWRIGHT,
      "run-server",
      "--host",
      HOST,
      "--port",
      String(PLAYWRIGHT_INNER_PORT),
    ],
    { stdio: "inherit" },
  );
  pw.on("close", (code) => {
    console.error(
      "githost browsers: Playwright's server ended (" + String(code) + ")",
    );
    process.exit(1);
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => {
      pw.kill("SIGTERM");
      process.exit(0);
    });
  const door = createServer((_req, res) => {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end(
      "githost's browsers: Playwright's server, at version " +
        (process.env.GITHOST_PLAYWRIGHT_VERSION ?? "?") +
        " (`chromium.connect`)\n",
    );
  });
  door.on("upgrade", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const why = missingBrowser(req, has);
    if (why !== null) return refuse(client, "501 Not Implemented", why);
    const upstream = connect(PLAYWRIGHT_INNER_PORT, HOST, () => {
      upstream.write(forwarded(req, PLAYWRIGHT_INNER_PORT, req.url ?? "/"));
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    // Either end closing ends the other, after what it sent has gone (end, not destroy).
    const fail = (): void => {
      upstream.destroy();
      client.destroy();
    };
    upstream.on("error", fail).on("close", () => client.end());
    client.on("error", fail).on("close", () => upstream.destroy());
  });
  // The door opens once the server behind it takes connections, so none is turned away at a start.
  await listening(PLAYWRIGHT_INNER_PORT);
  door.listen(PLAYWRIGHT_PORT, HOST, () =>
    console.error(
      `githost browsers: Playwright at ws://${HOST}:${String(PLAYWRIGHT_PORT)}/ (${["chromium", ...has].join(", ")})`,
    ),
  );
}

if (import.meta.main) await main();
