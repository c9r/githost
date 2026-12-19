// Rows per agent action, whole: everything one action costs in Durable Object storage, every object
// it reaches and every alarm it leaves behind, not one route's share. What turns a program's pace
// (pushes, tool calls and polls per agent-hour) into rows per hour.
//
//   node tests/system/rows-actions.ts
//
// starts its own counting serve, claimed by a person (the mock IdP, as tests/system/agents.test.ts
// claims it), with a runner and two agents in running sessions, so it prices what only agents a
// person made do: messages between agents, a session's usage reports, the runner's polls, reports
// and transcript appends. SYSTEM_LOG=1 shows the serve's log.
//
// It also prices a held-back secret's use at the key door when the door has no answer cached: the
// engine's call for an agent in githost's own container, signed with the serve's own key, and that
// use's rows object by object.
//
// Each action runs REPEAT times, alone, with the serve's alarms quiet before and after, and its
// rows are everything the trace holds between. Prints a Markdown table: per action, rows read and
// written (mean of the runs), and the objects and alarms it reached.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { keysIn } from "../../config/keys.ts";
import {
  importSigningKey,
  signClaims,
} from "../../packages/lib/src/claims-sign.ts";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { readRows, traceNow, useKey } from "./rows.ts";
import { alarmsQuiet } from "./subrequests.ts";

const tmp = mkdtempSync(join(tmpdir(), "rows-actions-"));
/** The serve's state: its keys are there, so the engine's call can be made as the engine makes it. */
const state = join(tmp, "state");
const TOKEN = randomBytes(12).toString("hex");
const REPEAT = Number(process.env.REPEAT ?? "3");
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
    ACCEPTANCE_TOKEN: TOKEN,
    ADMIN_CLAIM: code,
    GITHOST_COUNT_SUBREQUESTS: "1",
    GITHOST_STATE_DIR: state,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
/** The serve's last lines, printed when the held-back use is refused. */
const serveLog: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  serveLog.push(l);
  if (serveLog.length > 200) serveLog.shift();
  if (process.env.SYSTEM_LOG === "1") console.error(l);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});
if (!ready)
  throw new Error("serve exited before ready (SYSTEM_LOG=1 shows why)");
const run = promisify(execFile);

interface Agent {
  readonly name: string;
  readonly token: string;
}

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

async function admin(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${BASE}/acceptance/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status !== 201) throw new Error(`${path}: ${text}`);
  return JSON.parse(text);
}

async function agent(name: string): Promise<Agent> {
  return {
    name,
    token: String(field(await admin("agents", { name }), "token")),
  };
}

let rpc = 0;
async function tool(who: Agent, name: string, args: unknown): Promise<unknown> {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + who.token,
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
  const answer: unknown = await res.json();
  if (field(answer, "result", "isError") === true)
    throw new Error(`${name}: ${JSON.stringify(answer).slice(0, 400)}`);
  return field(answer, "result", "structuredContent");
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: tmp,
      GIT_AUTHOR_NAME: "rows",
      GIT_AUTHOR_EMAIL: "rows@example.invalid",
      GIT_COMMITTER_NAME: "rows",
      GIT_COMMITTER_EMAIL: "rows@example.invalid",
    },
  });
  return stdout;
}

const as = (who: Agent, url: string): string =>
  url.replace("://", `://${who.name}:${who.token}@`);

const suffix = Date.now().toString(36);
const writer = await agent("act-w-" + suffix);
const reader = await agent("act-r-" + suffix);
const url = String(
  field(
    await admin("repos", {
      name: "act-" + suffix,
      writers: [writer.name, reader.name],
    }),
    "url",
  ),
);
const repo = new URL(url).pathname.replace(/^\//, "").replace(/\.git$/, "");
const work = join(tmp, "work");
const copy = join(tmp, "copy");
await git(tmp, "clone", "-q", as(writer, url), work);
writeFileSync(join(work, "README.md"), "# act\n");
await git(work, "add", ".");
await git(work, "commit", "-q", "-m", "first");
await git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
await git(tmp, "clone", "-q", as(reader, url), copy);
const issue = Number(
  field(
    await tool(writer, "open_issue", { repo, title: "t", body: "x" }),
    "number",
  ),
);
let n = 0;

/** Each action an agent takes, as the program's agents take them. */
const ACTIONS: readonly [string, () => Promise<unknown>][] = [
  [
    "git push (one commit)",
    async () => {
      n++;
      writeFileSync(join(work, `f${String(n)}.txt`), String(n));
      await git(work, "add", ".");
      await git(work, "commit", "-q", "-m", String(n));
      await git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
    },
  ],
  ["git fetch (one new commit)", () => git(copy, "fetch", "-q", "origin")],
  ["git ls-remote", () => git(copy, "ls-remote", "origin")],
  ["whoami", () => tool(writer, "whoami", {})],
  ["record", () => tool(writer, "record", { repo })],
  ["read_file", () => tool(writer, "read_file", { repo, path: "README.md" })],
  ["issues", () => tool(writer, "issues", { repo })],
  ["issue", () => tool(writer, "issue", { repo, number: issue })],
  [
    "open_issue",
    () => tool(writer, "open_issue", { repo, title: "a", body: "x" }),
  ],
  [
    "comment (by the other agent)",
    () => tool(reader, "comment", { repo, number: issue, markdown: "c" }),
  ],
  [
    "commit_files",
    async () => {
      n++;
      await tool(writer, "commit_files", {
        repo,
        message: String(n),
        edits: [{ path: `g${String(n)}.txt`, content: String(n), base: null }],
      });
    },
  ],
  ["notifications", () => tool(writer, "notifications", {})],
  [
    "take_delivery, nothing waiting",
    () => tool(writer, "take_delivery", { wait: 0 }),
  ],
  [
    "take_delivery, a 25 s long-poll, nothing arrives",
    () => tool(writer, "take_delivery", { wait: 25 }),
  ],
];

/** One REST call that must succeed: its JSON. */
async function rest(
  method: string,
  path: string,
  token: string,
  body?: unknown,
  raw?: string,
): Promise<unknown> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type":
        raw === undefined ? "application/json" : "application/octet-stream",
    },
    ...(raw !== undefined
      ? { body: raw }
      : body === undefined
        ? {}
        : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
    );
  return text === "" ? null : JSON.parse(text);
}

// ---- agents a person made, running on a runner (docs/api/runners.md) ----
const person = (await claimFirstAdminSession(BASE, code, PERSON)).token;
const box = await rest("POST", "/api/v3/user/runners", person, {
  name: "box",
  capacity: 4,
});
const runner = String(field(box, "token"));
const shop = PERSON + "/shop";
await rest("POST", "/api/v3/user/repos", person, {
  name: "shop",
  private: true,
});

interface Running {
  readonly login: string;
  readonly session: string;
  readonly token: string;
}

/** Take the next start as the runner and say it's running: its session. */
async function takenUp(name: string): Promise<string> {
  const taken = await rest("POST", "/api/runner/jobs/take", runner, {
    wait: 20,
  });
  const session = String(field(taken, "job", "session"));
  await rest(
    "POST",
    `/api/runner/jobs/${String(field(taken, "job", "id"))}/ack`,
    runner,
    {
      ok: true,
      native_id: "native-" + session,
      workdir: "/w/" + name,
    },
  );
  return session;
}

/** Make agent `name` with a grant on the shop, start it, and take its start job as the runner. */
async function started(name: string): Promise<Running> {
  const login = String(
    field(
      await rest("POST", "/api/v3/user/agents", person, {
        name,
        grant: {
          permissions: { contents: "write", issues: "write" },
          repositories: [shop],
          budget_usd: 10,
        },
      }),
      "login",
    ),
  );
  await rest(
    "PUT",
    `/api/v3/repos/${shop}/collaborators/${encodeURIComponent(login)}`,
    person,
    {
      permission: "push",
    },
  );
  await tool({ name: PERSON, token: person }, "start_agent", {
    agent: login,
    message: "work",
  });
  const session = await takenUp(name);
  const token = String(
    field(
      await rest("POST", `/api/runner/sessions/${session}/token`, runner),
      "token",
    ),
  );
  return { login, session, token };
}

const lead = await started("lead");
const worker = await started("worker");
const leadAgent: Agent = { name: lead.login, token: lead.token };
const workerAgent: Agent = { name: worker.login, token: worker.token };
let turn = 0;
let transcriptAt = 0;
const LINE =
  JSON.stringify({ type: "assistant", message: "x".repeat(900) }) + "\n";

/** What only running agents and their runner do. */
const RUNNING: readonly [string, () => Promise<unknown>][] = [
  [
    "send, one agent to another",
    () => tool(leadAgent, "send", { to: worker.login, text: "a message" }),
  ],
  [
    "send, then the receiver takes and acks it",
    async () => {
      await tool(leadAgent, "send", { to: worker.login, text: "a message" });
      const took = await tool(workerAgent, "take_delivery", { wait: 5 });
      const id = field(took, "delivery", "id");
      if (id !== undefined && id !== null)
        await tool(workerAgent, "ack_delivery", { id });
    },
  ],
  [
    "report_usage, one turn (the plugin, per turn)",
    async () => {
      turn++;
      await tool(workerAgent, "report_usage", {
        session: worker.session,
        turns: [
          {
            turn: `t-${String(turn)}-${suffix}`,
            state: "idle",
            at: new Date().toISOString(),
            usage: [
              {
                model: "claude-opus-5-5",
                requests: 3,
                input_tokens: 1000,
                output_tokens: 200,
                cache_creation_input_tokens: 300,
                cache_read_input_tokens: 5000,
              },
            ],
          },
        ],
      });
    },
  ],
  [
    "runner report, two sessions unchanged (every 60 s)",
    () =>
      rest("POST", "/api/runner/report", runner, {
        sessions: [lead, worker].map((r) => ({
          session: r.session,
          agent: r.login,
          state: "running",
          native_id: "native-" + r.session,
        })),
        folders: [],
        disk_free: 50_000_000_000,
        budgets: [],
      }),
  ],
  [
    "transcript append, ~1 KB (every 30 s in a turn)",
    async () => {
      await rest(
        "PUT",
        `/api/runner/sessions/${worker.session}/transcript?offset=${String(transcriptAt)}`,
        runner,
        undefined,
        LINE,
      );
      transcriptAt += Buffer.byteLength(LINE);
    },
  ],
  [
    "runner jobs/take, nothing waiting",
    () => rest("POST", "/api/runner/jobs/take", runner, { wait: 0 }),
  ],
  [
    "session asleep, then running (a working/idle change)",
    async () => {
      await rest(
        "POST",
        `/api/runner/sessions/${worker.session}/state`,
        runner,
        { state: "asleep" },
      );
      await rest(
        "POST",
        `/api/runner/sessions/${worker.session}/state`,
        runner,
        { state: "running" },
      );
    },
  ],
  [
    "session token refresh (hourly)",
    () => rest("POST", `/api/runner/sessions/${worker.session}/token`, runner),
  ],
];

// ---- a database Project, as an agent organizes one (docs/api/projects-v2.md) ----

/** One GraphQL call as `token`: its data, or a throw naming its errors. */
async function gql(token: string, query: string): Promise<unknown> {
  const answer = await rest("POST", "/api/graphql", token, { query });
  const errors = field(answer, "errors");
  if (errors !== undefined)
    throw new Error(`graphql: ${JSON.stringify(errors).slice(0, 400)}`);
  return field(answer, "data");
}

/** What came back from each Projects action's first run, for whoever reads the walk. */
const walked: string[] = [];
const said = (what: string, v: unknown): unknown => {
  walked.push(`${what}: ${JSON.stringify(v)}`);
  return v;
};

const viewerId = String(
  field(await gql(person, "{viewer{id}}"), "viewer", "id"),
);
const shopId = String(
  field(
    await gql(person, `{repository(owner:"${PERSON}",name:"shop"){id}}`),
    "repository",
    "id",
  ),
);
const made = await gql(
  person,
  `mutation{createProjectV2(input:{ownerId:"${viewerId}",title:"Launch",repositoryId:"${shopId}"}){projectV2{id number}}}`,
);
const projectId = String(field(made, "createProjectV2", "projectV2", "id"));
const projectNumber = Number(
  field(made, "createProjectV2", "projectV2", "number"),
);
const fieldId = async (q: string, ...path: string[]): Promise<string> =>
  String(field(await gql(person, q), ...path));
const priority = await fieldId(
  `mutation{createProjectV2Field(input:{projectId:"${projectId}",dataType:SINGLE_SELECT,name:"Priority",singleSelectOptions:[{name:"P0",color:RED,description:""},{name:"P1",color:YELLOW,description:""}]}){projectV2Field{... on ProjectV2SingleSelectField{id}}}}`,
  "createProjectV2Field",
  "projectV2Field",
  "id",
);
const points = await fieldId(
  `mutation{createProjectV2Field(input:{projectId:"${projectId}",dataType:NUMBER,name:"Points"}){projectV2Field{... on ProjectV2Field{id}}}}`,
  "createProjectV2Field",
  "projectV2Field",
  "id",
);
const due = await fieldId(
  `mutation{createProjectV2Field(input:{projectId:"${projectId}",dataType:DATE,name:"Due"}){projectV2Field{... on ProjectV2Field{id}}}}`,
  "createProjectV2Field",
  "projectV2Field",
  "id",
);
const boardView = String(
  field(
    await gql(
      person,
      `mutation{createProjectV2View(input:{projectId:"${projectId}",name:"Board",layout:BOARD_LAYOUT}){projectV2View{id}}}`,
    ),
    "createProjectV2View",
    "projectV2View",
    "id",
  ),
);
const VIEW_READ =
  "name layout filter groupByFields(first:1){nodes{... on ProjectV2SingleSelectField{name}}} sortByFields(first:5){nodes{direction field{... on ProjectV2Field{name}}}} sliceByField{... on ProjectV2SingleSelectField{name}} fieldSums{count fields{... on ProjectV2Field{name}}} roadmap{zoom targetField{... on ProjectV2Field{name}}}";
const projectsPath = `/api/v3/users/${PERSON}/projectsV2/${String(projectNumber)}`;
let flip = false;
const firstRun = new Set<string>();
const once = (name: string, v: unknown): unknown => {
  if (firstRun.has(name)) return v;
  firstRun.add(name);
  return said(name, v);
};

const me: Agent = { name: PERSON, token: person };
const at = { owner: PERSON, number: projectNumber };
const added = await tool(me, "project_add_item", { ...at, title: "Plan it" });
said("MCP project_add_item (a draft)", added);
const itemId = Number(field(added, "item", "item"));
let estimate = 0;
let dateFields = 0;

const PROJECTS: readonly [string, () => Promise<unknown>][] = [
  [
    "MCP projects (a person's)",
    async () => {
      const listed = await tool(me, "projects", { owner: PERSON });
      // The person's own private Project shows to them (their Tenant says they're its owner).
      const shown = field(listed, "projects");
      if (!Array.isArray(shown) || shown.length === 0)
        throw new Error("projects: " + JSON.stringify(listed));
      return once("MCP projects", listed);
    },
  ],
  [
    "MCP project_view (a view's first page)",
    async () =>
      once(
        "MCP project_view (view 2)",
        await tool(me, "project_view", { ...at, view: 2 }),
      ),
  ],
  [
    "MCP project_set_item (Priority and Points by name)",
    async () => {
      estimate++;
      return once(
        "MCP project_set_item",
        await tool(me, "project_set_item", {
          ...at,
          item: itemId,
          values: { Priority: "P0", Points: estimate },
        }),
      );
    },
  ],
  [
    "MCP project_add_field (a date)",
    async () =>
      once(
        "MCP project_add_field",
        await tool(me, "project_add_field", {
          ...at,
          name: `Date ${String(++dateFields)}`,
          type: "date",
        }),
      ),
  ],
  [
    "MCP project_save_view (group, sort, sums, moved first)",
    async () =>
      once(
        "MCP project_save_view",
        await tool(me, "project_save_view", {
          ...at,
          view: 1,
          group_by: "Priority",
          sort: [{ field: "Points", direction: "desc" }],
          sums: { fields: ["Points"], count: true },
          after: 0,
        }),
      ),
  ],
  [
    "MCP project_add_item (a draft)",
    () => tool(me, "project_add_item", { ...at, title: "Another" }),
  ],
  [
    "updateProjectV2View, a view saved whole (group, sort, slice, sums, roadmap)",
    async () => {
      flip = !flip;
      return once(
        "updateProjectV2View",
        await gql(
          person,
          `mutation{updateProjectV2View(input:{viewId:"${boardView}",filter:"${flip ? "is:open" : "is:issue"}",configuration:{groupByFieldIds:["${priority}"],sortByFields:[{fieldId:"${points}",direction:DESC}],sliceByFieldId:"${priority}",fieldSums:{fieldIds:["${points}"],count:true},roadmap:{zoom:QUARTER,targetFieldId:"${due}"}}}){projectV2View{${VIEW_READ}}}}`,
        ),
      );
    },
  ],
  [
    "updateProjectV2ViewPosition (a view moved first)",
    async () =>
      once("updateProjectV2ViewPosition, then the views' order", [
        await gql(
          person,
          `mutation{updateProjectV2ViewPosition(input:{projectId:"${projectId}",viewId:"${boardView}"}){projectV2View{name}}}`,
        ),
        await gql(
          person,
          `{node(id:"${projectId}"){... on ProjectV2{views(first:10){nodes{name}}}}}`,
        ),
      ]),
  ],
  [
    "REST GET …/projectsV2/:n/views",
    async () =>
      once(
        "GET views (names, group_by, slice_by)",
        (
          (await rest("GET", projectsPath + "/views", person)) as {
            name: string;
            group_by: unknown;
            slice_by: unknown;
          }[]
        ).map((v) => [v.name, v.group_by, v.slice_by]),
      ),
  ],
  [
    "REST PATCH …/projectsV2/:n/views/:v (slice cleared, moved after view 1)",
    async () =>
      once(
        "PATCH view 2 {slice_by: null, after: 1}",
        field(
          await rest("PATCH", projectsPath + "/views/2", person, {
            slice_by: null,
            after: 1,
          }),
          "slice_by",
        ),
      ),
  ],
  [
    "repository.projectsV2 (a repository's Projects)",
    async () =>
      once(
        "repository.projectsV2",
        await gql(
          person,
          `{repository(owner:"${PERSON}",name:"shop"){projectsV2(first:10){totalCount nodes{number title}}}}`,
        ),
      ),
  ],
];

// ---- a held-back secret's use by an agent in githost's own container (MECHANISMS.md §9) ----
const shopRepoId = Number(
  field(await rest("GET", `/api/v3/repos/${shop}`, person), "id"),
);
const personId = Number(field(await rest("GET", "/api/v3/user", person), "id"));
await rest("PUT", "/api/v3/user/claude-key", person, {
  key: "sk-ant-stand-in-rows",
});
const boxed = String(
  field(
    await rest("POST", "/api/v3/user/agents", person, {
      name: "boxed",
      grant: {
        permissions: { contents: "write", issues: "write" },
        repositories: [shop],
        budget_usd: 10,
      },
    }),
    "login",
  ),
);
await rest(
  "PUT",
  `/api/v3/repos/${shop}/collaborators/${encodeURIComponent(boxed)}`,
  person,
  { permission: "push" },
);
const boxedId = Number(
  field(
    await rest("GET", `/api/v3/users/${encodeURIComponent(boxed)}`, person),
    "id",
  ),
);
const goal = Number(
  field(
    await rest("POST", `/api/v3/repos/${shop}/issues`, person, { title: "g" }),
    "number",
  ),
);
/** Start `boxed` on the runner `on`. */
async function startBoxed(on: string): Promise<unknown> {
  return await tool({ name: PERSON, token: person }, "start_agent", {
    agent: boxed,
    message: "work",
    runner: on,
    goal: { repo: shop, number: goal },
    fresh: true,
  });
}
// The start on githost gives the agent its container's runner, which the claim is judged by. This serve runs no
// containers, so that session ends at once; one on the computer stays open, and the use reads the same rows.
await startBoxed("githost");
let startedBoxed: unknown;
for (let tries = 0; startedBoxed === undefined; tries++)
  try {
    startedBoxed = await startBoxed(String(field(box, "id")));
  } catch (e) {
    if (tries === 20) throw e;
    await new Promise((done) => setTimeout(done, 500));
  }
await takenUp("boxed");
const held_back = { hosts: ["example.com"] };
await rest("PUT", `/api/v3/repos/${shop}/codespaces/secrets/OF_REPO`, person, {
  value: "made-up",
  held_back,
});
await rest("PUT", "/api/v3/user/codespaces/secrets/OF_PERSON", person, {
  value: "made-up",
  held_back,
  agents: "all",
  selected_repository_ids: [shopRepoId],
});
const ring = keysIn(join(state, "keys.json")).service.engine;
if (ring === undefined) throw new Error("the serve's state has no engine key");
const engineKey = await importSigningKey(ring, {
  iss: "engine",
  ring: "service",
});

/** What the key door asks on a miss, as the engine asks it (agent-githost.ts callAs): it may. */
async function useSecret(secret: string): Promise<void> {
  const now = Date.now();
  const claim = await signClaims(
    engineKey,
    {
      sub: { kind: "service", purpose: "container", for: boxedId },
      aud: ["auth"],
      exp: now + 60_000,
      rid: crypto.randomUUID(),
    },
    now,
  );
  const res = await fetch(BASE + "/api/runner/secrets/use", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + claim,
      "Content-Type": "application/json",
      "x-githost-owner": String(personId),
    },
    body: JSON.stringify({ secret }),
  });
  const answer: unknown = await res.json();
  if (field(answer, "may") !== true) {
    console.error(
      "start_agent answered " + JSON.stringify(startedBoxed),
      "\nthe serve's last lines:\n" + serveLog.slice(-80).join("\n"),
    );
    throw new Error(`use ${secret}: ${JSON.stringify(answer).slice(0, 400)}`);
  }
}

const HELD: readonly [string, () => Promise<unknown>][] = [
  [
    "held-back secret's use, a repository's",
    () => useSecret(`r${String(shopRepoId)}:OF_REPO`),
  ],
  [
    "held-back secret's use, a person's",
    () => useSecret(`a${String(personId)}:OF_PERSON`),
  ],
];

const rows: string[] = [
  "| Action | Read | Written | What it reached (invocations per action) |",
  "|---|--:|--:|---|",
];
// ACTIONS=projects prices only the Projects actions; any other value, the actions whose name has it.
const ONLY = process.env.ACTIONS;
const priced =
  ONLY === "projects"
    ? PROJECTS
    : [...HELD, ...RUNNING, ...ACTIONS, ...PROJECTS].filter(
        ([name]) => ONLY === undefined || name.includes(ONLY),
      );
for (const [name, act] of priced) {
  await act(); // warm: a first use's own costs (a cache's fill) aren't the action's
  await alarmsQuiet(BASE);
  const since = await traceNow(BASE);
  for (let i = 0; i < REPEAT; i++) await act();
  await alarmsQuiet(BASE);
  const uses = await readRows(BASE, since);
  const read = uses.reduce((s, u) => s + u.read, 0) / REPEAT;
  const written = uses.reduce((s, u) => s + u.written, 0) / REPEAT;
  // Each object and route reached: how often per action, and its rows read per action, so a
  // reader sees where an action's rows go, and the costliest statement there.
  const reached = new Map<
    string,
    { count: number; read: number; top: Map<string, number> }
  >();
  for (const u of uses) {
    const r = reached.get(useKey(u)) ?? { count: 0, read: 0, top: new Map() };
    r.count++;
    r.read += u.read;
    for (const t of u.top) r.top.set(t.sql, (r.top.get(t.sql) ?? 0) + t.read);
    reached.set(useKey(u), r);
  }
  const what = [...reached]
    .sort(([, a], [, b]) => b.read - a.read)
    .map(([k, r]) => {
      const [sql, most] = [...r.top].sort(([, a], [, b]) => b - a)[0] ?? [];
      return (
        `${k}${r.count === REPEAT ? "" : ` ×${(r.count / REPEAT).toFixed(1)}`} ` +
        `${String(Math.round(r.read / REPEAT))} R` +
        (process.env.ROWS_DETAIL === "1" && sql !== undefined
          ? ` (most: ${String(Math.round((most ?? 0) / REPEAT))} R in \`${sql.replace(/\|/g, "/")}\`)`
          : "")
      );
    })
    .join("; ");
  rows.push(
    `| ${name} | ${String(Math.round(read))} | ${String(Math.round(written))} | ${what} |`,
  );
  if (HELD.some(([held]) => held === name))
    for (const key of reached.keys()) {
      const of = uses.filter((u) => useKey(u) === key);
      const sum = (k: "read" | "written"): string =>
        (of.reduce((s, u) => s + u[k], 0) / REPEAT).toFixed(1);
      const top = (of.at(-1)?.top ?? [])
        .map((t) => `${String(t.read)}: ${t.sql.replaceAll("|", "\\|")}`)
        .join("; ");
      rows.push(
        `| · ${key} | ${sum("read")} | ${sum("written")} | ${top.replaceAll("\n", " ")} |`,
      );
    }
  console.error(
    `${name}: ${String(Math.round(read))} read, ${String(Math.round(written))} written`,
  );
}
console.log(rows.join("\n"));
if (walked.length > 0) console.log("\nWhat came back:\n" + walked.join("\n"));
rmSync(tmp, { recursive: true, force: true });
serve.kill("SIGTERM");
await idp.close();
