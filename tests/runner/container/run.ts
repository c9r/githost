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
  states: { session: string; state: string; why?: string; saves: number }[];
  saves: number;
  disk: Record<string, number>;
  transcripts: Record<string, number>;
  answers: {
    text?: string;
    command?: string;
    model: string;
    tools: string[];
    messages: number;
    said: string;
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
  // Its home, to look into: a container that has ended can't be asked.
  if (process.env.KEEP !== undefined)
    docker(["cp", `${NAME}:/home/agent`, process.env.KEEP], false);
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
function boot(saveSecs = 3): void {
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
    ...[
      "-e",
      `GITHOST_CLAUDE=${CLAUDE}`,
      "-e",
      `GITHOSTD_SAVE_SECS=${String(saveSecs)}`,
      IMAGE,
    ],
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
  if (process.env.KEEP !== undefined)
    docker(["cp", `${NAME}:/home/agent`, process.env.KEEP], false);
  throw new Error(`the container never ended: ${docker(["logs", NAME])}`);
}
const said = (s: State, text: RegExp): boolean =>
  s.answers.some((a) => text.test(a.text ?? ""));
/** The conversation as the last answer named it: a wake or resume may go on in a copy, under a new id. */
const latest = (): string => {
  const acks = Object.entries(state().acks) as [
    string,
    { native_id?: string },
  ][];
  const named = acks
    .sort(([a], [b]) => Number(a.slice(1)) - Number(b.slice(1)))
    .flatMap(([, a]) => (a.native_id === undefined ? [] : [a.native_id]));
  return named.at(-1) ?? "";
};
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

  // githost's storage goes away just as the session would fall asleep: it isn't asleep until it's
  // saved, because then its container, and its only copy, may go.
  ask("/test/away", { away: "/disk/" });
  docker([
    "exec",
    NAME,
    "sh",
    "-c",
    "echo last-words > ~/.githostd/agents/a1/last.txt",
  ]);
  await sleep(30_000);
  assert.ok(
    !state().states.some((y) => y.state === "asleep"),
    "not asleep while it can't be saved",
  );
  assert.equal(docker(["inspect", "-f", "{{.State.Running}}", NAME]), "true");
  ask("/test/away", { away: null });
  s = await until("asleep", (x) => x.states.some((y) => y.state === "asleep"));
  assert.ok((s.states.find((y) => y.state === "asleep")?.saves ?? 0) > 0);
  console.log(await ends());
  step("idle: saved, then asleep, then the container ended by itself");

  job("j2", "wake", "s1");
  boot();
  await until("the folder is back", (x) => x.acks.j2 !== undefined);
  assert.equal(
    docker(["exec", NAME, "cat", "/home/agent/.githostd/agents/a1/last.txt"]), // paths-ok: inside the container
    "last-words",
  );
  step("githost's storage away as it fell asleep: it waited, and lost nothing");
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
  job("j4", "resume", "s2", {
    resumes: "s1",
    native_id: latest(),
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
    native_id: latest(),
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
    docker(["exec", NAME, "cat", "/home/agent/.githostd/agents/a1/work.txt"]), // paths-ok
    "half",
  );
  // Its turn was cut off, and Claude Code resumed without a word would wait for ever: it's told.
  await until("told it was cut off", (x) =>
    x.answers.some((a) =>
      a.said.startsWith("The machine you were working on stopped"),
    ),
  );
  console.log(await ends());
  step(
    "killed while working: told so at its wake, and asleep again once it had answered",
  );
  // What it did after the wake, in a copy of the conversation, reaches githost's transcript once,
  // after what came before.
  const transcript = (session: string): string =>
    docker([
      "exec",
      GATEWAY,
      "node",
      "-e",
      `fetch("http://127.0.0.1/test/transcript?session=${session}").then(async (r) => process.stdout.write(await r.text()))`,
    ]);
  const s3 = transcript("s3");
  const told = s3.indexOf("The machine you were working on stopped");
  assert.ok(told > 0, "the wake's words are in the transcript");
  assert.ok(
    s3.indexOf("REMEMBER the red key") < told,
    "after what came before",
  );
  assert.equal(
    s3.split("REMEMBER the red key").length,
    2,
    "nothing is sent twice",
  );
  step(
    "killed while working: what it did after its wake is in githost's transcript",
  );
  job("j8", "stop", "s3");
  boot();
  await until("stopped after dying", (x) => x.acks.j8?.ok === true);
  await ends();
  job("j9", "resume", "s4", {
    resumes: "s3",
    native_id: latest(),
    message: "RECALL",
  });
  boot();
  s = await until("both notes", (x) =>
    said(x, /^I remember: the blue door; the red key$/),
  );
  step("killed while working: its file and its conversation came back");
  await ends();

  // Cloudflare's stop for inactivity: SIGTERM to every process, and 5 s later it's gone. Nothing has
  // saved this work before: the next save is ten minutes away.
  job("j10", "stop", "s4");
  boot();
  await until("stopped once more", (x) => x.acks.j10?.ok === true);
  await ends();
  job("j11", "resume", "s5", {
    resumes: "s4",
    native_id: latest(),
    // Told again, it finds the work done: the conversation may be saved without the command in it.
    message: "RUN test -e late.txt || { echo late > late.txt && sleep 600; }",
  });
  boot(600);
  await until("it has the job", (x) => x.acks.j11?.ok === true);
  await until(
    "its file is written",
    () =>
      docker(
        ["exec", NAME, "sh", "-c", "cat ~/.githostd/agents/a1/late.txt"],
        false,
      ) === "late",
  );
  docker(["exec", "-u", "root", NAME, "sh", "-c", "kill -TERM -1"], false);
  docker(["kill", "-s", "TERM", NAME], false);
  await sleep(5000);
  docker(["rm", "-f", NAME]);
  job("j12", "wake", "s5", { cut: "its container was stopped" });
  boot();
  await until("woken after Cloudflare's stop", (x) => x.acks.j12?.ok === true);
  assert.equal(
    docker(["exec", NAME, "cat", "/home/agent/.githostd/agents/a1/late.txt"]), // paths-ok
    "late",
  );
  await until("told how", (x) =>
    x.answers.some((a) => a.said.includes("(its container was stopped)")),
  );
  step("stopped with five seconds' notice: what it had just written was saved");
  await ends();

  // Claude refuses for good, as it would a request it can't take: the turn ends halfway, and Claude
  // Code then looks as it does after any turn.
  job("j13", "stop", "s5");
  boot();
  await until("stopped for the last time", (x) => x.acks.j13?.ok === true);
  await ends();
  job("j14", "resume", "s6", {
    resumes: "s5",
    native_id: latest(),
    message: "RUN sleep 8 && echo unseen",
  });
  const commands = state().answers.filter(
    (a) => a.command !== undefined,
  ).length;
  boot();
  await until(
    "its last command runs",
    (x) => x.answers.filter((a) => a.command !== undefined).length > commands,
  );
  ask("/test/away", { away: "/claude/", status: 400 });
  s = await until("asleep, and why", (x) =>
    x.states.some((y) => y.session === "s6" && y.state === "asleep"),
  );
  assert.match(
    s.states.find((y) => y.session === "s6" && y.state === "asleep")?.why ?? "",
    /^its last turn failed: API Error: 400/,
  );
  ask("/test/away", { away: null });
  step("its turn failed for good: githost is told why it sleeps");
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

  // Started again on another model and effort: the same conversation goes on, on the new ones, and
  // a wake in a new container, which is told them again, keeps them.
  const chosen = {
    agent: { ...agent, model: "claude-sonnet-5-5", effort: "high" },
  };
  const ranOn = (x: State, from: number): string[] => [
    ...new Set(
      x.answers
        .slice(from)
        .filter((a) => a.tools.length > 0)
        .map((a) => a.model),
    ),
  ];
  job("j15", "stop", "s6");
  boot();
  await until("stopped", (x) => x.acks.j15 !== undefined);
  await ends();
  let earlier = state().answers.length;
  job("j16", "resume", "s7", {
    resumes: "s6",
    native_id: latest(),
    message: "RECALL",
    ...chosen,
  });
  boot();
  s = await until("resumed on another model, and answered", (x) =>
    x.answers.slice(earlier).some((a) => a.tools.length > 0),
  );
  assert.equal(s.acks.j16?.resumed, true, JSON.stringify(s.acks.j16));
  assert.deepEqual(ranOn(s, earlier), ["claude-sonnet-5-5 high"]);
  const recalled = s.answers.slice(earlier).find((a) => a.tools.length > 0);
  assert.ok((recalled?.messages ?? 0) > 2, JSON.stringify(recalled));
  step("a conversation resumed on another model and effort goes on, on those");
  await until("asleep", (x) =>
    x.states.some((y) => y.session === "s7" && y.state === "asleep"),
  );
  await ends();
  earlier = state().answers.length;
  job("j17", "wake", "s7", { cut: "its container stopped", ...chosen });
  boot();
  s = await until("woken, and answered", (x) =>
    x.answers.slice(earlier).some((a) => a.tools.length > 0),
  );
  assert.deepEqual(ranOn(s, earlier), ["claude-sonnet-5-5 high"]);
  step("and so does its next wake");
  await ends();

  // A slip in either: what whoever started it is told, and that it doesn't look alive.
  const slip = async (
    n: number,
    session: string,
    over: object,
  ): Promise<{ ack: unknown; states: unknown[]; ran: string[] }> => {
    job(`j${String(n)}`, "stop", `s${String(n === 18 ? 7 : 8)}`);
    boot();
    await until("stopped", (x) => x.acks[`j${String(n)}`] !== undefined);
    await ends();
    const from = state().answers.length;
    const id = `j${String(n + 1)}`;
    job(id, "start", session, {
      message: "REMEMBER a slip",
      ...chosenAs(over),
    });
    boot();
    const x = await until(
      "the slip is answered for",
      (y) =>
        y.acks[id]?.ok === false ||
        y.states.some((z) => z.session === session && z.state === "asleep"),
      180,
    );
    const told = {
      ack: x.acks[id],
      states: x.states.filter((y) => y.session === session),
      ran: ranOn(x, from),
    };
    console.log(JSON.stringify(told));
    await ends();
    return told;
  };
  const chosenAs = (over: object): object => ({
    agent: { ...agent, model: "claude-opus-5-5", effort: "medium", ...over },
  });
  const noModel = await slip(18, "s8", { model: "claude-opus-55" });
  assert.match(
    JSON.stringify([noModel.ack, noModel.states]),
    /failed.*claude-opus-55/,
  );
  step("a model that doesn't exist ends its first turn, and says which");
  await slip(20, "s9", { effort: "hihg" });
  step("an effort that doesn't exist: what Claude Code did is above");
  s = state();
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
