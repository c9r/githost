// A walk, not a test: whether an agent's container stops when it's idle, and stays up for an agent under
// Remote Control, whose person talks to it from the Claude app, where githost can't hear them to wake it.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-idle.ts                   (Linux, away.ts)
//
// Three agents, one at a time, each in a real container with githostd and a fake `claude`
// (crates/githostd/tests/fake-claude.ts) that finishes its turn and sits idle, as Claude Code does:
//   control   no Remote Control: its container must stop by itself. Without this, the next could pass only
//             because nothing ever sleeps.
//   stopped   under Remote Control: its container must still run long after the control's had gone, and go
//             once the agent is stopped.
//   dropped   the same, but its session's process dies instead: its container must go too.
// The Claude app itself isn't here: that needs a person's real login.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "rhea";
const SHOP = `${PERSON}/shop`;
/** githostd's own idle timeout here, where a job says none. */
const IDLE_SECS = 10;
/** How long an idle agent under Remote Control is watched: several times what the control needs. */
const WATCH_SECS = 150;
/** The longest a container may take to go once nothing keeps it. */
const GONE_SECS = 120;
/** The longest a container may take to start and its first turn to end. */
const UP_SECS = 120;

const scratch = mkdtempSync(join(tmpdir(), "walk-idle-"));
const claude = join(scratch, "claude");
const fake = readFileSync(
  join(ROOT, "crates/githostd/tests/fake-claude.ts"),
).toString("base64");
// One file, since one is mounted: it unpacks the fake beside the container's own files and runs it, and
// tells each session to stay alive and idle once its turn is over. The fake keeps everything in one folder,
// where Claude Code, and so githostd, keeps its trusted folders beside it in ~/.claude.json.
writeFileSync(
  claude,
  `#!/bin/sh
export CLAUDE_CONFIG_DIR="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
mkdir -p "$CLAUDE_CONFIG_DIR"
[ -e "$CLAUDE_CONFIG_DIR/.claude.json" ] || ln -s "$HOME/.claude.json" "$CLAUDE_CONFIG_DIR/.claude.json"
f=/tmp/fake-claude.ts
if [ ! -s "$f" ]; then echo ${fake} | base64 -d > "$f.$$" && mv "$f.$$" "$f"; fi
case " $* " in *" --bg "*) [ -e .fake-claude.json ] || echo '{"stayAlive": true}' > .fake-claude.json ;; esac
exec node "$f" "$@"
`,
  { mode: 0o755 },
);

const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
    GITHOST_AGENT_KEEP: "1",
    GITHOST_AGENT_CLAUDE: claude,
    GITHOST_AGENT_ENV: `GITHOSTD_IDLE_SECS=${String(IDLE_SECS)}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (l.includes("[agent-containers]")) console.error(l);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    said.push(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});
if (!ready)
  throw new Error("serve exited before ready:\n" + said.slice(-60).join("\n"));

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));
const field = (v: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((o, k) => Reflect.get(Object(o), k), v);

let token = "";
async function rest(
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + "/api/v3" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
    );
  return text === "" ? null : JSON.parse(text);
}

/** `value` as GitHub's clients send a secret: sealed to the public key `key`. */
async function seal(value: string, key: string): Promise<string> {
  const from = join(ROOT, "apps/repo/package.json");
  const nacl = createRequire(from)("tweetnacl") as {
    box: {
      (
        m: Uint8Array,
        nonce: Uint8Array,
        to: Uint8Array,
        secret: Uint8Array,
      ): Uint8Array;
      keyPair: () => { publicKey: Uint8Array; secretKey: Uint8Array };
    };
  };
  const { blake2b } = (await import(
    pathToFileURL(join(from, "../node_modules/@noble/hashes/blake2.js")).href
  )) as {
    blake2b: (m: Uint8Array, o: { readonly dkLen: number }) => Uint8Array;
  };
  const to = new Uint8Array(Buffer.from(key, "base64"));
  const own = nacl.box.keyPair();
  const nonce = blake2b(new Uint8Array([...own.publicKey, ...to]), {
    dkLen: 24,
  });
  const boxed = nacl.box(
    new TextEncoder().encode(value),
    nonce,
    to,
    own.secretKey,
  );
  return Buffer.concat([own.publicKey, boxed]).toString("base64");
}

/** Containers of this walk, newest first: `docker ps`'s ids, with `all` those that exited too. */
const containers = (all: boolean): string[] =>
  execFileSync(
    "docker",
    ["ps", ...(all ? ["-a"] : []), "-q", "--filter", "name=githost-ac-"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter((s) => s !== "");

/** Seconds until `met`, or null when `secs` passed first. */
async function until(secs: number, met: () => boolean): Promise<number | null> {
  const began = Date.now();
  while (Date.now() - began < secs * 1000) {
    if (met()) return Math.round((Date.now() - began) / 1000);
    await sleep(1_000);
  }
  return null;
}

/** A file githostd keeps, copied out since its container may have exited. */
function kept(id: string, name: string): string {
  const to = join(scratch, name);
  const r = spawnSync(
    "docker",
    ["cp", `${id}:/home/agent/.githostd/${name}`, to],
    { encoding: "utf8" },
  );
  return r.status === 0 ? readFileSync(to, "utf8") : r.stderr;
}

const failures: string[] = [];
function check(what: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "ok  " : "FAIL"}  ${what}: ${detail}`);
  if (!ok) failures.push(what);
}

/** Make an agent, start it, and wait for its first turn to be over in its container. */
async function up(name: string, remoteControl: boolean): Promise<string> {
  console.log(
    `\n## ${name} (${remoteControl ? "under Remote Control" : "no Remote Control"})`,
  );
  const login = String(
    field(
      await rest("POST", "/user/agents", {
        name,
        grant: { permissions: { contents: "write" }, repositories: [SHOP] },
      }),
      "login",
    ),
  );
  const path = encodeURIComponent(login);
  await rest("PUT", `/repos/${SHOP}/collaborators/${path}`, {
    permission: "push",
  });
  await rest("POST", `/users/${path}/sessions`, {
    message: "walk",
    remote_control: remoteControl,
  });
  const came = await until(UP_SECS, () => containers(false).length > 0);
  if (came === null) throw new Error(`${name}: no container started`);
  const id = containers(false)[0] ?? "";
  // The fake's own list says when the turn is done and the process is idle.
  let seen = "";
  const idle = await until(UP_SECS, () => {
    const r = spawnSync("docker", ["exec", id, "claude", "agents", "--json"], {
      encoding: "utf8",
    });
    seen = r.stdout + r.stderr;
    return /"state":\s*"done"/.test(r.stdout);
  });
  const state = kept(id, "state.json");
  console.log(
    `its container started after ${String(came)} s; its turn was over ${String(idle)} s later. githostd holds:`,
    /"remote_control":\s*(true|false)/.exec(state)?.[0] ?? "no remote_control",
    /"idle_timeout_minutes":\s*(null|\d+)/.exec(state)?.[0] ??
      "no idle_timeout_minutes",
  );
  // Nothing after this means anything unless the session really ran, as asked, and is idle.
  // githost hears that it's running from githostd a moment after the turn may be over.
  const wanted = `running, remote_control ${String(remoteControl)}`;
  let now = await sessionOf(login);
  for (let i = 0; i < 6 && now !== wanted; i++) {
    await sleep(1_000);
    now = await sessionOf(login);
  }
  if (idle === null || now !== wanted)
    throw new Error(
      `${name}: not idle and running as asked (${now}); claude's list: ${seen.slice(0, 600)}`,
    );
  return login;
}

const sessionOf = async (login: string): Promise<string> => {
  const s = field(
    await rest("GET", `/users/${encodeURIComponent(login)}/sessions`),
    "sessions",
    0,
  );
  return `${String(field(s, "state"))}, remote_control ${String(field(s, "remote_control"))}`;
};

try {
  ({ token } = await claimFirstAdminSession(BASE, code, PERSON));
  await rest("PUT", "/user/claude-key", {
    key: "sk-ant-stand-in-" + "w".repeat(40),
  });
  await rest("POST", "/user/repos", { name: "shop", auto_init: true });
  // A made-up Claude login: nothing here reaches Anthropic.
  const key = await rest("GET", "/user/codespaces/secrets/public-key");
  await rest(
    "PUT",
    "/user/codespaces/secrets/REMOTE_CONTROL_CREDENTIALS_JSON",
    {
      key_id: field(key, "key_id"),
      encrypted_value: await seal(
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "stand-in-access",
            refreshToken: "stand-in-refresh",
            expiresAt: Date.now() + 86_400_000,
            scopes: ["user:inference", "user:sessions:claude_code"],
          },
        }),
        String(field(key, "key")),
      ),
    },
  );

  const control = await up("control", false);
  const slept = await until(GONE_SECS, () => containers(false).length === 0);
  check(
    "without Remote Control, an idle agent's container stops",
    slept !== null,
    `${slept === null ? "still up" : "gone"} after ${String(slept ?? GONE_SECS)} s; its session: ${await sessionOf(control)}`,
  );
  if (slept === null) throw new Error("the rest would prove nothing");

  const stopped = await up("stopped", true);
  const went = await until(WATCH_SECS, () => containers(false).length === 0);
  check(
    "under Remote Control, an idle agent's container stays up",
    went === null,
    `${went === null ? "still up" : "gone"} after ${String(went ?? WATCH_SECS)} s, where the control's went in ${String(slept)} s; its session: ${await sessionOf(stopped)}`,
  );
  if (went === null) {
    await rest("POST", `/users/${encodeURIComponent(stopped)}/stop`, {});
    const gone = await until(GONE_SECS, () => containers(false).length === 0);
    check(
      "and goes once its agent is stopped",
      gone !== null,
      `${gone === null ? "still up" : "gone"} after ${String(gone ?? GONE_SECS)} s; its session: ${await sessionOf(stopped)}`,
    );
  }

  if (containers(false).length === 0) {
    const dropped = await up("dropped", true);
    const id = containers(false)[0] ?? "";
    const killed = spawnSync(
      "docker",
      // The brackets keep the pattern from matching this shell's own command line.
      ["exec", id, "sh", "-c", "kill -9 $(pgrep -f '[_]_session')"],
      { encoding: "utf8" },
    );
    const gone =
      killed.status === 0
        ? await until(GONE_SECS, () => containers(false).length === 0)
        : null;
    check(
      "and goes once its session's process dies",
      gone !== null,
      killed.status === 0
        ? `${gone === null ? "still up" : "gone"} after ${String(gone ?? GONE_SECS)} s; its session: ${await sessionOf(dropped)}`
        : `its process couldn't be killed: ${killed.stderr}`,
    );
  }
} catch (e) {
  failures.push("the walk itself");
  console.error(e);
} finally {
  if (failures.length > 0) {
    for (const id of containers(true)) {
      const logs = spawnSync("docker", ["logs", "--tail", "60", id], {
        encoding: "utf8",
      });
      console.log(`\n## ${id}: docker logs\n${logs.stdout}${logs.stderr}`);
      console.log(
        `\n## ${id}: githostd's records\n${kept(id, "records.jsonl").split("\n").slice(-40).join("\n")}`,
      );
    }
    console.log(
      "\n## the serve's log\n" +
        said
          .filter((l) => !l.includes('"status":200'))
          .slice(-120)
          .join("\n"),
    );
  }
  serve.kill("SIGTERM");
  await idp.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(
  failures.length > 0 ? `\nWALK FAILED: ${failures.join("; ")}` : "\nWALK OK",
);
process.exit(failures.length > 0 ? 1 : 0);
