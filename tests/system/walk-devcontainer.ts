// A walk, not a test: a person starts an agent on a repository that has a devcontainer.json, and opens
// the agent's machine to see it applied. Every step is the surface a person uses: REST for the key, the
// repository and its file; MCP's start_agent; the machine page's own endpoint (/-/machine) for the files.
//
//   GITHOST_AGENT_GITHOSTD=$(node scripts/agent-githostd.ts) node tests/system/walk-devcontainer.ts   (a Mac)
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-devcontainer.ts           (Linux, away.ts)
//
// Starts its own serve with agents' containers on (GITHOST_AGENT_CONTAINERS=1: githostd under Docker,
// scripts/agent-container-host.ts). Prints what each step answered. SYSTEM_LOG=1 shows the serve's log.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const PERSON = "rhea";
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

let failed = false;
try {
  const { token, session } = await claimFirstAdminSession(BASE, code, PERSON);
  step(
    "PUT /api/v3/user/claude-key",
    await rest("PUT", "/api/v3/user/claude-key", token, {
      key: "sk-ant-stand-in-" + "w".repeat(40),
    }),
  );
  await rest("POST", "/api/v3/user/repos", token, {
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
      `/api/v3/repos/${PERSON}/shop/contents/.devcontainer/devcontainer.json`,
      token,
      {
        message: "A devcontainer",
        content: Buffer.from(JSON.stringify(config, null, 2)).toString(
          "base64",
        ),
      },
    ),
  );
  const issue = await rest(
    "POST",
    `/api/v3/repos/${PERSON}/shop/issues`,
    token,
    {
      title: "Walk the devcontainer",
    },
  );
  const started = await tool(token, "start_agent", {
    agent: "walker",
    grant: {
      permissions: { contents: "write", issues: "write" },
      repositories: [`${PERSON}/shop`],
    },
    goal: {
      repo: `${PERSON}/shop`,
      number: Reflect.get(Object(issue), "number"),
    },
    message: "walk",
  });
  step("MCP start_agent", started);
  const agentLogin = String(Reflect.get(Object(started), "agent"));
  // The machine: until githostd has applied the config (postCreateCommand wrote its file), or WALK_MINUTES.
  const until = Date.now() + Number(process.env.WALK_MINUTES ?? "6") * 60_000;
  let listed = "";
  let made: string | null = null;
  while (Date.now() < until && made === null) {
    await new Promise((r) => setTimeout(r, 5_000));
    const ls = await machine(session, "ls", { agent: agentLogin, path: "" });
    listed = `${String(ls.status)} ${(await ls.text()).slice(0, 800)}`;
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
  if (made === null || !made.includes("devcontainer-applied")) failed = true;
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  if (failed) step("the serve's log (the end)", "\n" + said.slice(-200).join("\n"));
  // What githostd said: the container is kept for this (GITHOST_AGENT_KEEP=1) until serve stops.
  if (failed)
    for (const id of execFileSync(
      "docker",
      ["ps", "-aq", "--filter", "name=githost-ac-"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter((s) => s !== ""))
      for (const [what, args] of [
        [`docker logs ${id} (the end)`, ["logs", "--tail", "120", id]],
        // What devcontainer.rs wrote as it applied the config: nothing of it is in githostd's own output.
        [
          "the creation log",
          [
            "exec",
            id,
            "cat",
            "/workspaces/.codespaces/.persistedshare/creation.log",
          ],
        ],
      ] as const) {
        const r = spawnSync("docker", args, { encoding: "utf8" });
        console.log(`\n## ${what}\n${r.stdout}${r.stderr}`);
      }
  serve.kill("SIGTERM");
  await idp.close();
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
process.exit(failed ? 1 : 0);
