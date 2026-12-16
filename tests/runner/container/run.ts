// The agents' image, run as githost runs it but on this machine's Docker: the real Claude Code and
// githostd, with gateway.ts in githost's and Claude's place. No key, no model, no githost.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:dev .
//   node tests/runner/container/run.ts [image] [key|token]
//
// Each container is thrown away, its disk with it, so whatever the agent still has came back from
// where it was saved.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const IMAGE = process.argv[2] ?? "githost-agent:dev";
/** What Claude Code is told it runs on (the engine's agent-start.ts): `key` or `token`. */
const CLAUDE = process.argv[3] ?? "key";
const HERE = dirname(fileURLToPath(import.meta.url));
const NAME = `githost-agent-test-${String(process.pid)}`;
const GATEWAY = `${NAME}-gateway`;

function docker(args: string[], ok = true): string {
  const r = spawnSync("docker", args, { encoding: "utf8" });
  if (ok) assert.equal(r.status, 0, `docker ${args.join(" ")}: ${r.stderr}`);
  return `${r.stdout}${r.stderr}`.trim();
}
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

type State = {
  acks: Record<
    string,
    { ok: boolean; resumed?: boolean; error?: string; why?: string }
  >;
  states: { session: string; state: string; saves: number }[];
  saves: number;
  disk: Record<string, number>;
  transcripts: Record<string, number>;
  answers: {
    text?: string;
    command?: string;
    model: string;
    tools: string[];
    messages: number;
  }[];
  sent: { runner: string[]; claude: string[]; disk: string[] };
};

/** Asked from inside the gateway's own container, so nothing has to be published. */
function ask(path: string, body?: unknown): unknown {
  const code = `fetch("http://127.0.0.1${path}", ${
    body === undefined
      ? "{}"
      : JSON.stringify({ method: "POST", body: JSON.stringify(body) })
  }).then(async (r) => console.log(await r.text()))`;
  return JSON.parse(docker(["exec", GATEWAY, "node", "-e", code])) as unknown;
}
const state = (): State => ask("/test/state") as State;
async function until(
  what: string,
  f: (s: State) => boolean,
  secs = 60,
): Promise<State> {
  for (let i = 0; i < secs * 2; i++) {
    const s = state();
    if (f(s)) return s;
    await sleep(500);
  }
  console.error(docker(["logs", NAME], false));
  console.error(
    docker(
      [
        "exec",
        NAME,
        "sh",
        "-c",
        "claude agents --json --all; tail -n 12 ~/.claude/projects/*/*.jsonl | cut -c1-700",
      ],
      false,
    ),
  );
  console.error(JSON.stringify(state(), null, 1));
  throw new Error(`never: ${what}`);
}

const agent = { login: "a1", name: "a1", email: "1+a1@noreply.example" };
const job = (
  id: string,
  kind: string,
  session: string,
  more: object = {},
): void => {
  ask("/test/job", {
    id,
    kind,
    session,
    agent,
    repos: [],
    by: "maya",
    ...more,
  });
};
function boot(): void {
  docker([
    ...[
      "run",
      "-d",
      "--name",
      NAME,
      "--network",
      NAME,
      "--memory",
      "4g",
      "--cpus",
      "0.5",
    ],
    ...[
      "-e",
      "GITHOST_URL=http://gateway.internal",
      "-e",
      "GITHOST_GATEWAY=http://gateway.internal",
    ],
    ...[
      "-e",
      "GITHOSTD_TOKEN=placeholder",
      "-e",
      "GITHOSTD_IDLE_SECS=5",
      "-e",
      "GITHOSTD_TICK_SECS=2",
    ],
    ...["-e", `GITHOST_CLAUDE=${CLAUDE}`, "-e", "GITHOSTD_SAVE_SECS=3", IMAGE],
  ]);
}
/** The container ends by itself, with nothing to do; then it's gone. */
async function ends(): Promise<string> {
  for (let i = 0; i < 120; i++) {
    const [running, code] = docker([
      "inspect",
      "-f",
      "{{.State.Running}} {{.State.ExitCode}}",
      NAME,
    ]).split(" ");
    if (running === "false") {
      const log = docker(["logs", NAME]);
      docker(["rm", "-f", NAME]);
      assert.equal(code, "0", log);
      return log;
    }
    await sleep(500);
  }
  throw new Error(`the container never ended: ${docker(["logs", NAME])}`);
}
const said = (s: State, text: RegExp): boolean =>
  s.answers.some((a) => text.test(a.text ?? ""));
const step = (t: string): void => console.log(`ok  ${t}`);

try {
  docker(["network", "create", NAME]);
  docker([
    ...[
      "run",
      "-d",
      "--name",
      GATEWAY,
      "--network",
      NAME,
      "--network-alias",
      "gateway.internal",
      "--network-alias",
      "mcp.githost.internal",
    ],
    ...["-v", `${HERE}:/repo/tests/runner/container:ro`],
    ...[
      "-v",
      `${join(HERE, "../../../plugins/githost/test")}:/repo/plugins/githost/test:ro`,
    ],
    ...[
      "node:24-trixie-slim",
      "node",
      "/repo/tests/runner/container/gateway.ts",
    ],
  ]);
  await sleep(1500);

  job("j1", "start", "s1", {
    message:
      "REMEMBER the blue door\nRUN echo made-here > work.txt && sudo id -un && cat work.txt",
  });
  boot();
  let s = await until("the session ran its command", (x) =>
    said(x, /made-here/),
  );
  assert.equal(s.acks.j1?.ok, true);
  assert.ok(
    said(s, /root\\nmade-here/),
    "sudo works, with no permission asked",
  );
  // The stand-in of the kind it was told, where the gateway looks for it.
  const sent = s.sent.claude.join("\n");
  if (CLAUDE === "token")
    assert.match(
      sent,
      /authorization=Bearer githost-adds-the-token x-api-key=none/,
    );
  else assert.match(sent, /githost-adds-the-key/);
  step("a start: the agent works in its container");
  // As if a person had signed in to Claude here: theirs, so it must not be saved.
  docker(["exec", NAME, "sh", "-c", "echo '{}' > ~/.claude/.credentials.json"]);

  s = await until("asleep", (x) => x.states.some((y) => y.state === "asleep"));
  assert.ok((s.states.find((y) => y.state === "asleep")?.saves ?? 0) > 0);
  console.log(await ends());
  step("idle: saved, then asleep, then the container ended by itself");

  job("j2", "wake", "s1");
  boot();
  await until("the folder is back", (x) => x.acks.j2 !== undefined);
  const signIn = docker(
    [
      "exec",
      NAME,
      "sh",
      "-c",
      "ls ~/.claude/.credentials.json ~/.githostd/agents/a1/work.txt",
    ],
    false,
  );
  assert.match(signIn, /^\/\S*work\.txt$/m, "the agent's file came back");
  assert.doesNotMatch(
    signIn,
    /^\/\S*\.credentials\.json$/m,
    "the sign-in didn't",
  );
  s = await until("the wake is answered", (x) => x.acks.j2 !== undefined);
  assert.equal(s.acks.j2?.ok, true, JSON.stringify(s.acks.j2));
  console.log(await ends());
  step("a wake in a new container resumes the session");

  job("j3", "stop", "s1");
  boot();
  await until("stopped", (x) => x.acks.j3?.ok === true);
  await ends();
  const native = (state().acks.j1 as unknown as { native_id: string })
    .native_id;
  job("j4", "resume", "s2", {
    resumes: "s1",
    native_id: native,
    message: "RECALL",
  });
  boot();
  s = await until("it answers from memory", (x) => said(x, /^I remember/));
  assert.equal(s.acks.j4?.resumed, true, JSON.stringify(s.acks.j4));
  assert.ok(said(s, /^I remember: the blue door$/), JSON.stringify(s.answers));
  step("stopped, then resumed in another container: it remembers");
  await ends();

  // Sudden death: no signal, no goodbye, while a command runs.
  job("j5", "stop", "s2");
  boot();
  await until("stopped again", (x) => x.acks.j5?.ok === true);
  await ends();
  job("j6", "resume", "s3", {
    resumes: "s2",
    native_id: native,
    message: "REMEMBER the red key\nRUN echo half > work.txt && sleep 600",
  });
  boot();
  s = await until("its command runs", (x) =>
    x.answers.some((a) => a.command?.includes("half") === true),
  );
  const before = s.saves;
  await until("saved while it works", (x) => x.saves > before + 1, 30);
  docker(["kill", "-s", "KILL", NAME]);
  docker(["rm", "-f", NAME]);
  job("j7", "wake", "s3");
  boot();
  s = await until("woken after dying", (x) => x.acks.j7 !== undefined);
  assert.equal(s.acks.j7?.ok, true, JSON.stringify(s.acks.j7));
  assert.equal(
    (s.acks.j7 as { already?: string }).already,
    undefined,
    "a process of the last container isn't taken for a running one",
  );
  assert.equal(
    docker(["exec", NAME, "cat", "/home/agent/.githostd/agents/a1/work.txt"]),
    "half",
  );
  // Its turn was cut off, and nothing tells it to go on: it stays up, read as still working.
  await sleep(8000);
  console.log(docker(["exec", NAME, "claude", "agents", "--json", "--all"]));
  job("j8", "stop", "s3");
  await until("stopped after dying", (x) => x.acks.j8?.ok === true);
  await ends();
  job("j9", "resume", "s4", {
    resumes: "s3",
    native_id: native,
    message: "RECALL",
  });
  boot();
  s = await until("both notes", (x) =>
    said(x, /^I remember: the blue door; the red key$/),
  );
  step("killed while working: its file and its conversation came back");
  await ends();

  s = state();
  // What it was started on, through every wake and resume, whatever pays for it.
  assert.deepEqual(
    [
      ...new Set(
        s.answers.filter((a) => a.tools.length > 0).map((a) => a.model),
      ),
    ],
    ["claude-opus-5-5 medium"],
  );
  step("the same model and effort throughout");
  console.log(
    JSON.stringify(
      {
        saves: s.saves,
        disk: s.disk,
        transcripts: s.transcripts,
        sent: s.sent,
      },
      null,
      1,
    ),
  );
} finally {
  docker(["rm", "-f", NAME, GATEWAY], false);
  docker(["network", "rm", NAME], false);
}
