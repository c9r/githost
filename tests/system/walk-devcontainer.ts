// A walk, not a test: a person starts an agent on a repository that has a devcontainer.json, and opens
// the agent's machine to see it applied. Every step is the surface a person uses: REST for the key, the
// repository and its file; MCP's start_agent; the machine page's own endpoint (/-/machine) for the files.
//
//   GITHOST_AGENT_GITHOSTD=$(node scripts/agent-githostd.ts) node tests/system/walk-devcontainer.ts   (a Mac)
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-devcontainer.ts           (Linux, away.ts)
//
// WALK_ORG=1 walks the other side: the repository is an organization's, which the agent's owner can write to
// but doesn't own, so the file is withheld: the creation log says so, and nothing in it ran.
//
// Starts its own serve with agents' containers on (GITHOST_AGENT_CONTAINERS=1: githostd under Docker,
// scripts/agent-container-host.ts). Prints what each step answered. SYSTEM_LOG=1 shows the serve's log.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const PERSON = "rhea";
/** Whose repository it is: the agent's owner's, or an organization's. */
const ORG = process.env.WALK_ORG === "1" ? "millworks" : null;
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: join(import.meta.dirname, "../.."),
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
    GITHOST_AGENT_KEEP: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
// Everything the serve said, for a walk that fails: a boot that never reaches Docker says why only here.
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (process.env.SYSTEM_LOG === "1" || l.includes("[agent-containers]"))
    console.error(l);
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
  throw new Error("serve exited before ready (SYSTEM_LOG=1 shows why)");

const step = (what: string, v: unknown): void => {
  console.log(
    `\n## ${what}\n${typeof v === "string" ? v : JSON.stringify(v, null, 2).slice(0, 1500)}`,
  );
};

async function rest(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + path, {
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

let rpc = 0;
async function tool(
  token: string,
  name: string,
  args: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpc,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const answer = (await res.json()) as {
    result?: {
      isError?: boolean;
      structuredContent?: unknown;
      content?: unknown;
    };
  };
  if (answer.result?.isError === true)
    throw new Error(`${name}: ${JSON.stringify(answer).slice(0, 600)}`);
  return answer.result?.structuredContent ?? answer.result?.content;
}

/** The machine page's endpoint, as the page's island calls it: the person's session, same origin. */
async function machine(
  session: string,
  op: string,
  query: Record<string, string>,
): Promise<Response> {
  return await fetch(
    `${BASE}/-/machine/${op}?${new URLSearchParams(query).toString()}`,
    {
      headers: { Cookie: `githost_session=${session}`, Origin: BASE },
    },
  );
}

/** The agents' containers up now. */
const running = (): readonly string[] =>
  execFileSync("docker", ["ps", "-q", "--filter", "name=githost-ac-"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((id) => id !== "");

/** What the machine's creation log says so far: empty until there's one. */
const creationLog = (): string =>
  running()
    .map(
      (id) =>
        spawnSync(
          "docker",
          [
            "exec",
            id,
            "cat",
            "/workspaces/.codespaces/.persistedshare/creation.log",
          ],
          { encoding: "utf8" },
        ).stdout,
    )
    .join("");

let failed = false;
try {
  const { token, session } = await claimFirstAdminSession(BASE, code, PERSON);
  step(
    "PUT /api/v3/user/claude-key",
    await rest("PUT", "/api/v3/user/claude-key", token, {
      key: "sk-ant-stand-in-" + "w".repeat(40),
    }),
  );
  if (ORG !== null)
    await rest("POST", "/api/v3/admin/organizations", token, { login: ORG });
  const reposOf =
    ORG === null ? "/api/v3/user/repos" : `/api/v3/orgs/${ORG}/repos`;
  const shop = `${ORG ?? PERSON}/shop`;
  await rest("POST", reposOf, token, {
    name: "shop",
    auto_init: true,
  });
  const config = {
    name: "walk",
    containerEnv: { WALK: "devcontainer-applied" },
    postCreateCommand: 'echo "$WALK" > walk-made.txt',
  };
  step(
    "PUT contents .devcontainer/devcontainer.json",
    await rest(
      "PUT",
      `/api/v3/repos/${shop}/contents/.devcontainer/devcontainer.json`,
      token,
      {
        message: "A devcontainer",
        content: Buffer.from(JSON.stringify(config, null, 2)).toString(
          "base64",
        ),
      },
    ),
  );
  const issue = await rest("POST", `/api/v3/repos/${shop}/issues`, token, {
    title: "Walk the devcontainer",
  });
  const agent = await rest("POST", "/api/v3/user/agents", token, {
    name: "walker",
    grant: {
      permissions: { contents: "write", issues: "write" },
      repositories: [shop],
    },
  });
  // The grant bounds what it may do; its role on the repository is what lets it read and clone it.
  await rest(
    "PUT",
    `/api/v3/repos/${shop}/collaborators/${encodeURIComponent(String(Reflect.get(Object(agent), "login")))}`,
    token,
    { permission: "push" },
  );
  const started = await tool(token, "start_agent", {
    agent: Reflect.get(Object(agent), "login"),
    goal: { repo: shop, number: Reflect.get(Object(issue), "number") },
    message: "walk",
  });
  step("MCP start_agent", started);
  const agentLogin = String(Reflect.get(Object(started), "agent"));
  // The machine: until githostd has applied the config (postCreateCommand wrote its file), or WALK_MINUTES.
  const until = Date.now() + Number(process.env.WALK_MINUTES ?? "6") * 60_000;
  let listed = "";
  let made: string | null = null;
  let up = false;
  let withheld: string | null = null;
  while (Date.now() < until && made === null && withheld === null) {
    await new Promise((r) => setTimeout(r, 5_000));
    const ls = await machine(session, "ls", { agent: agentLogin, path: "" });
    const now = `${String(ls.status)} ${(await ls.text()).slice(0, 800)}`;
    if (now !== listed) console.log(`the machine's folder: ${now}`);
    listed = now;
    // It ran and has gone: nothing more will be written.
    if (up && !ls.ok) break;
    up ||= ls.ok;
    if (ORG !== null && up) {
      const log = creationLog();
      if (log.includes("isn't applied")) withheld = log;
    }
    for (const path of [
      "shop/walk-made.txt",
      "walk-made.txt",
      "work/shop/walk-made.txt",
    ]) {
      const f = await machine(session, "file", { agent: agentLogin, path });
      if (f.ok) {
        made = `${path}: ${await f.text()}`;
        break;
      }
    }
  }
  step("GET /-/machine/ls (the agent's folder, as its page lists it)", listed);
  step(
    "GET /-/machine/file walk-made.txt (written by postCreateCommand from containerEnv)",
    made ?? "not found",
  );
  if (ORG === null) {
    if (made === null || !made.includes("devcontainer-applied")) failed = true;
  } else {
    step(
      "the creation log (the file was there, and withheld)",
      withheld ?? "never said so",
    );
    // It's written once the repository is cloned, when the commands would have run.
    const env = running().map((id) =>
      spawnSync(
        "docker",
        [
          "exec",
          id,
          "sh",
          "-c",
          "cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -c ^WALK=",
        ],
        { encoding: "utf8" },
      ).stdout.trim(),
    );
    step("processes in the machine with the file's WALK set", env);
    if (
      withheld === null ||
      made !== null ||
      env.length !== 1 ||
      env[0] !== "0"
    )
      failed = true;
  }
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  if (failed)
    step(
      "the serve's log (the end)",
      "\n" +
        said
          // One a poll, and nothing in them.
          .filter((l) => !l.includes("outcome=viewer"))
          .slice(-200)
          .join("\n"),
    );
  // What githostd said: the container is kept for this (GITHOST_AGENT_KEEP=1) until serve stops.
  if (failed)
    for (const id of execFileSync(
      "docker",
      ["ps", "-aq", "--filter", "name=githost-ac-"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter((s) => s !== "")) {
      const logs = spawnSync("docker", ["logs", "--tail", "120", id], {
        encoding: "utf8",
      });
      step(`docker logs ${id} (the end)`, logs.stdout + logs.stderr);
      // githostd's output names what failed and never why, since a container's output counts as published.
      // Why is in its records, and in the creation log. Copied out, since the container may have exited.
      const copied = (path: string): string => {
        const to = join(tmpdir(), `walk-${id}-${basename(path)}`);
        const r = spawnSync("docker", ["cp", `${id}:${path}`, to], {
          encoding: "utf8",
        });
        if (r.status !== 0) return r.stderr;
        const text = readFileSync(to, "utf8");
        rmSync(to);
        return text;
      };
      step(
        "githostd's records of what failed",
        copied("/home/agent/.githostd/records.jsonl")
          .split("\n")
          .filter((l) => /fail|not_cloned|No such|Error/i.test(l))
          .join("\n"),
      );
      step(
        "the creation log",
        copied("/workspaces/.codespaces/.persistedshare/creation.log"),
      );
    }
  serve.kill("SIGTERM");
  await idp.close();
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
process.exit(failed ? 1 : 0);
