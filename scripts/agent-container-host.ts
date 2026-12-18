// Local development's agent containers: what Cloudflare's Containers platform does for ContainerDomain
// in production, done with Docker on this machine (apps/engine/src/agent-container-stand-in.ts).
// serve:system starts it with GITHOST_AGENT_CONTAINERS=1. Nothing deployed uses it.
//
//   node scripts/agent-container-host.ts --listen 127.0.0.1:<port> --door http://127.0.0.1:<door port>
//
// Environment: AGENT_CONTAINER_SECRET (what every call carries, x-githost-stand-in), and optionally
// GITHOST_AGENT_IMAGE (default githost-agent:main, one of the images already built from
// crates/githostd/Dockerfile), GITHOST_AGENT_GITHOSTD (a Linux githostd to mount over the image's, so a
// walk runs the checkout's: scripts/agent-githostd.ts builds one), GITHOST_AGENT_PLUGIN (default the
// checkout's plugins/githost), and GITHOST_AGENT_CLAUDE (an executable mounted as `claude`: a fake harness
// for walks that need no model), GITHOST_AGENT_ENV (`NAME=value` pairs, space-separated, added to every
// start's environment: GITHOSTD_IDLE_SECS=10 for a walk of sleep), and GITHOST_AGENT_KEEP=1 (an exited
// container is left for `docker logs`; removed when the host stops).
//
// On Linux the container shares the machine's network (one at a time, since each door is port 7703).
//
// To kill one mid-turn, as a machine dies: `docker kill githost-ac-<ContainerDomain's name>`.
//
// For ContainerDomain's stand-in, under /c/<name>:
//   GET            whether it runs: {running}
//   POST /start    {env, instance, internet}: `docker run` with that environment, its calls to githost's
//                  own hosts sent back here (below)
//   POST /wait     answers {exitCode} when it exits, then removes it
//   POST /destroy  `docker rm -f`;  POST /signal?n=  `docker kill -s`
//   ANY  /port/<port>/<path>  its port, WebSockets included (the machine door, the tunnel)
// For the container itself, under /e/<name>/<host>/<path>: a call it made to one of githost's hosts
// (GITHOST_GATEWAY, GITHOST_LOGIN_DOOR), carried to the engine's AgentContainerDoor with the secret, as the
// platform's intercept carries it to ContainerEgress.
//
// Every container it starts is named githost-ac-* and labeled with this checkout. When it stops it removes
// its checkout's containers and their volumes, since the disk is shared, and leaves other checkouts' alone.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { promisify } from "node:util";

const run = promisify(execFile);
const SECRET_HEADER = "x-githost-stand-in";
const PREFIX = "githost-ac-";
/** Marks this checkout's containers: several checkouts can be walking on one machine. */
const LABEL = `githost.agent-containers=${join(import.meta.dirname, "..")}`;

const { values } = parseArgs({
  options: { listen: { type: "string" }, door: { type: "string" } },
});
const [listenHost = "127.0.0.1", listenPort = "0"] = (
  values.listen ?? ""
).split(":");
const door = (values.door ?? "").replace(/\/+$/, "");
const secret = process.env.AGENT_CONTAINER_SECRET ?? "";
if (door === "" || secret === "")
  throw new Error(
    "agent-container-host: --door and AGENT_CONTAINER_SECRET are needed",
  );
const image = process.env.GITHOST_AGENT_IMAGE ?? "githost-agent:main";
const githostd = process.env.GITHOST_AGENT_GITHOSTD ?? "";
const plugin =
  process.env.GITHOST_AGENT_PLUGIN ??
  join(import.meta.dirname, "..", "plugins", "githost");
const claude = process.env.GITHOST_AGENT_CLAUDE ?? "";
const scratch = mkdtempSync(join(tmpdir(), "agent-containers-"));

/** Docker's name for ContainerDomain's: its characters, and short enough. */
const dockerName = (name: string): string =>
  PREFIX + name.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 60);

const log = (line: string): void => {
  console.error(`[agent-containers] ${line}`);
};

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await run("docker", args, { maxBuffer: 1 << 20 });
  return stdout.trim();
}

async function runs(name: string): Promise<boolean> {
  try {
    return (
      (await docker(
        "inspect",
        "-f",
        "{{.State.Running}}",
        dockerName(name),
      )) === "true"
    );
  } catch {
    return false;
  }
}

/** The loopback port Docker published the container's `port` on. */
async function published(name: string, port: number): Promise<number> {
  if (HOST_NETWORK) return port;
  const out = await docker("port", dockerName(name), `${String(port)}/tcp`);
  const m = /:(\d+)\s*$/m.exec(out.split("\n")[0] ?? "");
  if (m === null) throw new Error(`port ${String(port)} isn't published`);
  return Number(m[1]);
}

/**
 * Linux (GitHub's machines, through away.ts): the container shares the machine's network, so loopback is
 * the same loopback and nothing needs rewriting. Docker Desktop (a Mac) can't share it, so the container
 * reaches the machine by Docker's name for it and its door is published on loopback.
 */
const HOST_NETWORK = process.platform === "linux";
/** Where the container reaches this host. */
const HOST_IN_CONTAINER = HOST_NETWORK ? "127.0.0.1" : "host.docker.internal";
let selfPort = 0;

/**
 * The start's environment as the container must have it here: githost's own hosts (http://<host>,
 * which the platform intercepts) sent back here, and the instance's loopback origin as the container
 * reaches it.
 */
function envFor(
  name: string,
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    let value = v;
    if (k === "GITHOST_GATEWAY" || k === "GITHOST_LOGIN_DOOR") {
      const host = new URL(v).host;
      value = `http://${HOST_IN_CONTAINER}:${String(selfPort)}/e/${encodeURIComponent(name)}/${host}`;
    } else if (k === "GITHOST_URL" && !HOST_NETWORK)
      value = v.replace(
        /\/\/(127\.0\.0\.1|localhost)(?=[:/]|$)/,
        "//" + HOST_IN_CONTAINER,
      );
    out[k] = value;
  }
  for (const pair of (process.env.GITHOST_AGENT_ENV ?? "").split(/\s+/)) {
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

async function start(name: string, body: unknown): Promise<void> {
  const env = Reflect.get(Object(body), "env") as
    | Record<string, string>
    | undefined;
  // A stopped one left behind (its waiter gone with an earlier host) goes first.
  await docker("rm", "-f", "-v", dockerName(name)).catch(() => "");
  // The environment holds the start's secrets: a file only this host reads, gone once Docker has it.
  const file = join(scratch, `${dockerName(name)}.env`);
  writeFileSync(
    file,
    Object.entries(envFor(name, env ?? {}))
      .map(([k, v]) => `${k}=${v.replace(/\n/g, "\\n")}`)
      .join("\n") + "\n",
    { mode: 0o600 },
  );
  const args = [
    "run",
    "-d",
    "--name",
    dockerName(name),
    "--label",
    LABEL,
    "--env-file",
    file,
    // The machine door (apps/engine/src/machine-door.ts DOOR_PORT), on loopback only.
    ...(HOST_NETWORK
      ? ["--network", "host"]
      : [
          "--add-host",
          `${HOST_IN_CONTAINER}:host-gateway`,
          "-p",
          "127.0.0.1::7703",
        ]),
    ...(githostd === ""
      ? []
      : ["-v", `${githostd}:/usr/local/bin/githostd:ro`]),
    ...(plugin === "" ? [] : ["-v", `${plugin}:/opt/githost/plugin:ro`]),
    ...(claude === "" ? [] : ["-v", `${claude}:/usr/local/bin/claude:ro`]),
    image,
  ];
  try {
    await docker(...args);
  } finally {
    rmSync(file, { force: true });
  }
  log(`started ${dockerName(name)} (${image})`);
}

/** Answers when the container exits, with its code, and removes it and its volumes. */
async function wait(name: string): Promise<number> {
  let code: number;
  try {
    code = Number(await docker("wait", dockerName(name)));
  } catch {
    // Gone already (destroyed, or never started): as a kill.
    code = 137;
  }
  if (process.env.GITHOST_AGENT_KEEP !== "1")
    await docker("rm", "-f", "-v", dockerName(name)).catch(() => "");
  log(`${dockerName(name)} exited ${String(code)}`);
  return code;
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text === "" ? null : JSON.parse(text);
}

/** Carry `req` to `port` on loopback at `path`, as it came (WebSocket upgrades are `upgrade`'s). */
function proxy(
  req: IncomingMessage,
  res: ServerResponse,
  target: {
    port: number;
    path: string;
    headers: Record<string, string | string[] | undefined>;
  },
): void {
  const out = httpRequest(
    {
      host: "127.0.0.1",
      port: target.port,
      method: req.method,
      path: target.path,
      headers: target.headers,
    },
    (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    },
  );
  out.on("error", (e) => {
    if (!res.headersSent) reply(res, 502, { message: String(e) });
    else res.destroy();
  });
  req.pipe(out);
}

/** A raw upgrade to `port`: the request line and headers written, then bytes both ways. */
function tunnel(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  target: {
    port: number;
    path: string;
    headers: Record<string, string | string[] | undefined>;
  },
): void {
  const upstream = connect(target.port, "127.0.0.1", () => {
    const lines = [`${req.method ?? "GET"} ${target.path} HTTP/1.1`];
    for (const [k, v] of Object.entries(target.headers))
      if (v !== undefined)
        for (const one of Array.isArray(v) ? v : [v])
          lines.push(`${k}: ${one}`);
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  const end = (): void => {
    upstream.destroy();
    socket.destroy();
  };
  upstream.on("error", end);
  socket.on("error", end);
}

/** Where a request goes, from its path: the container's port, or the door; null for this host's own. */
async function targetOf(
  req: IncomingMessage,
): Promise<{
  port: number;
  path: string;
  headers: Record<string, string | string[] | undefined>;
} | null> {
  const url = new URL(req.url ?? "/", "http://host");
  const headers: Record<string, string | string[] | undefined> = {
    ...req.headers,
  };
  const e = /^\/e\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (e !== null) {
    // The container's call out: to the door, with the secret, as the platform's intercept would carry it.
    const doorUrl = new URL(door);
    headers[SECRET_HEADER] = secret;
    headers.host = doorUrl.host;
    return {
      port: Number(doorUrl.port),
      path: `/${e[1] ?? ""}/${e[2] ?? ""}${e[3] ?? "/"}${url.search}`,
      headers,
    };
  }
  const p = /^\/c\/([^/]+)\/port\/(\d+)(\/.*)?$/.exec(url.pathname);
  if (p === null) return null;
  if (req.headers[SECRET_HEADER] !== secret) throw new Refused();
  delete headers[SECRET_HEADER];
  const name = decodeURIComponent(p[1] ?? "");
  const port = await published(name, Number(p[2]));
  headers.host = `127.0.0.1:${String(port)}`;
  return { port, path: (p[3] ?? "/") + url.search, headers };
}

class Refused extends Error {}

const server = createServer((req, res) => {
  void (async () => {
    try {
      const target = await targetOf(req);
      if (target !== null) {
        proxy(req, res, target);
        return;
      }
      if (req.headers[SECRET_HEADER] !== secret) throw new Refused();
      const url = new URL(req.url ?? "/", "http://host");
      const m = /^\/c\/([^/]+)(\/[a-z]+)?$/.exec(url.pathname);
      if (m === null) {
        reply(res, 404, { message: "not found" });
        return;
      }
      const name = decodeURIComponent(m[1] ?? "");
      switch (`${req.method ?? ""} ${m[2] ?? ""}`) {
        case "GET ":
          reply(res, 200, { running: await runs(name) });
          return;
        case "POST /start":
          await start(name, await readJson(req));
          reply(res, 200, {});
          return;
        case "POST /wait":
          reply(res, 200, { exitCode: await wait(name) });
          return;
        case "POST /destroy":
          await docker("rm", "-f", "-v", dockerName(name)).catch(() => "");
          reply(res, 200, {});
          return;
        case "POST /signal":
          await docker(
            "kill",
            "-s",
            url.searchParams.get("n") ?? "15",
            dockerName(name),
          );
          reply(res, 200, {});
          return;
        default:
          reply(res, 405, { message: "not allowed" });
      }
    } catch (e) {
      if (e instanceof Refused)
        reply(res, 403, { message: "not the stand-in's caller" });
      else {
        const message = e instanceof Error ? e.message : String(e);
        log(`${req.method ?? ""} ${req.url ?? ""} failed: ${message}`);
        reply(res, 500, { message });
      }
    }
  })();
});

server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
  void targetOf(req).then(
    (target) => {
      if (target === null) socket.destroy();
      else tunnel(req, socket, head, target);
    },
    () => {
      socket.destroy();
    },
  );
});

/** Removes every container this checkout's hosts started, with their volumes. */
async function removeAll(): Promise<void> {
  const ids = (
    await docker("ps", "-aq", "--filter", `label=${LABEL}`).catch(() => "")
  )
    .split("\n")
    .filter((s) => s !== "");
  if (ids.length > 0) await docker("rm", "-f", "-v", ...ids).catch(() => "");
}

for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    void removeAll().finally(() => {
      rmSync(scratch, { recursive: true, force: true });
      process.exit(0);
    });
  });

// What an earlier host of this checkout left behind, if it was killed before it could clean up.
await removeAll().catch(() => undefined);
server.listen(Number(listenPort), listenHost, () => {
  const a = server.address();
  selfPort = typeof a === "object" && a !== null ? a.port : 0;
  log(`on http://${listenHost}:${String(selfPort)} (image ${image})`);
  console.log(`agent containers ready on ${String(selfPort)}`);
});
