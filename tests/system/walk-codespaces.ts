// A walk, not a test: a person lists, views, stops and starts their agent's machine with the real `gh codespace`
// (#471), as they would GitHub's. A person starts an agent on a repository; once its machine is up, gh reads it
// through GitHub's Codespaces API on this instance (GITHUB_API_URL), the way docs/api/codespaces.md says to.
//
//   GITHOST_AGENT_GITHOSTD=$(node scripts/agent-githostd.ts) node tests/system/walk-codespaces.ts   (a Mac)
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-codespaces.ts           (Linux, away.ts)
//
// Starts its own serve with agents' containers on, as walk-devcontainer.ts does. Prints what each step answered.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ghPath } from "../gh/fetch-gh.ts";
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

/** The agents' containers up now. */
const running = (): readonly string[] =>
  execFileSync("docker", ["ps", "-q", "--filter", "name=githost-ac-"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((id) => id !== "");

/** The real gh, as a person runs it against this instance: their token, this instance's API. */
/** A field of what an answer said, typed as nothing in particular. */
const field = (o: unknown, key: string): unknown =>
  Reflect.get(Object(o), key) as unknown;

const gh = (
  token: string,
  args: readonly string[],
): { ok: boolean; out: string } => {
  const r = spawnSync(ghPath(), args, {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: tmpdir(),
      // To gh, this host is an enterprise one: it sends GH_ENTERPRISE_TOKEN, never GH_TOKEN (docs/api/codespaces.md).
      GH_ENTERPRISE_TOKEN: token,
      GH_NO_UPDATE_NOTIFIER: "1",
      GITHUB_API_URL: BASE + "/api/v3",
      GITHUB_SERVER_URL: BASE,
      GH_PROMPT_DISABLED: "1",
      NO_COLOR: "1",
    },
  });
  return { ok: r.status === 0, out: (r.stdout + r.stderr).trim() };
};

/** Until gh lists its one codespace as `want`, saying each state on the way: false if `minutes` go by first. */
async function reaches(
  token: string,
  want: string,
  minutes: number,
): Promise<boolean> {
  const until = Date.now() + minutes * 60_000;
  let last = "";
  while (Date.now() < until) {
    const l = gh(token, ["codespace", "list", "--json", "name,state"]);
    const rows: unknown = l.ok ? JSON.parse(l.out) : [];
    const s = String(
      Array.isArray(rows) ? field((rows as unknown[])[0], "state") : "",
    );
    if (s !== last)
      console.log(`${new Date().toISOString()} gh lists it: ${s}`);
    last = s;
    if (s === want) return true;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  return false;
}

let failed = false;
const fail = (why: string): void => {
  failed = true;
  console.log("FAILED: " + why);
};
try {
  const { token, session } = await claimFirstAdminSession(BASE, code, PERSON);
  await rest("PUT", "/api/v3/user/claude-key", token, {
    key: "sk-ant-stand-in-" + "w".repeat(40),
  });
  const shop = `${PERSON}/shop`;
  const repo = await rest("POST", "/api/v3/user/repos", token, {
    name: "shop",
    auto_init: true,
  });
  const issue = await rest("POST", `/api/v3/repos/${shop}/issues`, token, {
    title: "Walk the codespace",
  });
  const agent = await rest("POST", "/api/v3/user/agents", token, {
    name: "walker",
    grant: {
      permissions: { contents: "write", issues: "write" },
      repositories: [shop],
    },
  });
  await rest(
    "PUT",
    `/api/v3/repos/${shop}/collaborators/${encodeURIComponent(String(field(agent, "login")))}`,
    token,
    { permission: "push" },
  );
  step(
    "gh codespace list, before any start",
    gh(token, ["codespace", "list", "--json", "name,state"]),
  );
  const started = await tool(token, "start_agent", {
    agent: field(agent, "login"),
    goal: { repo: shop, number: field(issue, "number") },
    message: "walk",
  });
  step("MCP start_agent", started);
  const agentLogin = String(field(started, "agent"));
  // Until its machine is up: its folder lists.
  const until = Date.now() + Number(process.env.WALK_MINUTES ?? "6") * 60_000;
  let up = false;
  while (Date.now() < until && !up) {
    await new Promise((r) => setTimeout(r, 5_000));
    up = (await machine(session, "ls", { agent: agentLogin, path: "" })).ok;
  }
  if (!up) fail("its machine never came up");
  const listed = gh(token, [
    "codespace",
    "list",
    "--json",
    "name,state,repository,machineName",
  ]);
  step("gh codespace list --json name,state,repository,machineName", listed);
  const rows: unknown = listed.ok ? JSON.parse(listed.out) : [];
  const first: unknown = Array.isArray(rows)
    ? (rows as unknown[])[0]
    : undefined;
  const named = field(first, "name");
  const name = typeof named === "string" ? named : "";
  if (!listed.ok || !Array.isArray(rows) || rows.length !== 1)
    fail("the list doesn't have its one codespace");
  if (field(first, "repository") !== shop)
    fail("the codespace isn't of " + shop);
  const byRepo = await rest(
    "GET",
    `/api/v3/user/codespaces?repository_id=${String(field(repo, "id"))}`,
    token,
  );
  step("GET /user/codespaces?repository_id= (the repository's)", byRepo);
  if (field(byRepo, "total_count") !== 1)
    fail("the repository's list doesn't have it");
  const viewed = gh(token, [
    "codespace",
    "view",
    "-c",
    name,
    "--json",
    "state,name,machineName,idleTimeoutMinutes",
  ]);
  step(`gh codespace view -c ${name}`, viewed);
  if (!viewed.ok) fail("view failed");
  // A shell on it, and a file each way (#472): through the Dev Tunnels relay this origin names, to githostd's door.
  const shell = gh(token, [
    "codespace",
    "ssh",
    "-c",
    name,
    "--",
    "echo walked-in; pwd; whoami",
  ]);
  step(`gh codespace ssh -c ${name} -- 'echo walked-in; pwd; whoami'`, shell);
  if (!shell.ok || !shell.out.includes("walked-in")) fail("no shell on it");
  const here = join(tmpdir(), "walk-cp-" + randomBytes(4).toString("hex"));
  writeFileSync(here, "carried across\n");
  const sent = gh(token, [
    "codespace",
    "cp",
    "-e",
    "-c",
    name,
    here,
    "remote:/tmp/walk-cp.txt",
  ]);
  step(`gh codespace cp -e -c ${name} <file> remote:/tmp/walk-cp.txt`, sent);
  const read = gh(token, [
    "codespace",
    "ssh",
    "-c",
    name,
    "--",
    "cat /tmp/walk-cp.txt",
  ]);
  step("gh codespace ssh -- cat /tmp/walk-cp.txt", read);
  if (!read.out.includes("carried across")) fail("the file didn't reach it");
  const back = here + ".back";
  const got = gh(token, [
    "codespace",
    "cp",
    "-e",
    "-c",
    name,
    "remote:/tmp/walk-cp.txt",
    back,
  ]);
  step("gh codespace cp -e remote:/tmp/walk-cp.txt <file>", got);
  if (!existsSync(back) || readFileSync(back, "utf8") !== "carried across\n")
    fail("the file didn't come back");
  // Its agent is at work (or was just asked to start): a stop never ends that, and says so.
  step(
    `gh codespace stop -c ${name}`,
    gh(token, ["codespace", "stop", "-c", name]),
  );
  // A real start and stop: its agent asleep (idle, two minutes by default) shuts its machine down; a person
  // starts it for a visit, which wakes the machine and not the agent, and gh may then stop it.
  if (!(await reaches(token, "Shutdown", 8)))
    fail("its idle agent's machine never shut down");
  step(
    `POST /api/v3/user/codespaces/${name}/start (its agent asleep)`,
    field(
      await rest(
        "POST",
        `/api/v3/user/codespaces/${name}/start`,
        token,
        {},
      ).catch((e: unknown) => ({ state: String(e) })),
      "state",
    ),
  );
  if (!(await reaches(token, "Available", 4)))
    fail("the started machine never came up");
  const visit = gh(token, ["codespace", "ssh", "-c", name, "--", "echo back"]);
  step("gh codespace ssh on the started machine", visit);
  if (!visit.out.includes("back")) fail("no shell on the started machine");
  const stopped = gh(token, ["codespace", "stop", "-c", name]);
  step(`gh codespace stop -c ${name} (started for a visit)`, stopped);
  if (!stopped.ok) fail("the stop was refused");
  if (!(await reaches(token, "Shutdown", 4)))
    fail("the stopped machine never listed as Shutdown");
  step("its container", running().length === 0 ? "gone" : "still running");
  // The agent stopped, as a person stops it: its container goes, and the list says so.
  step(
    "MCP suspend_agent",
    await tool(token, "suspend_agent", { agent: agentLogin, reason: "walked" }),
  );
  const ended = await reaches(token, "Shutdown", 3);
  step("its container", running().length === 0 ? "gone" : "still running");
  if (!ended) fail("its machine never listed as Shutdown");
  // `gh api` asks GH_HOST over https, which this http serve isn't: the same POST, as gh api sends it.
  step(
    `POST /api/v3/user/codespaces/${name}/start (its agent suspended: nothing to wake)`,
    await rest(
      "POST",
      `/api/v3/user/codespaces/${name}/start`,
      token,
      {},
    ).catch((e: unknown) => String(e)),
  );
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  if (failed)
    step(
      "the serve's log (the end)",
      "\n" +
        said
          .filter((l) => !l.includes("outcome=viewer"))
          .slice(-200)
          .join("\n"),
    );
  serve.kill("SIGTERM");
  await idp.close();
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
process.exit(failed ? 1 : 0);
