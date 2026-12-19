// The deploy as a deployment on a repository of the instance's (GitHub's Deployments API,
// docs/api/deployments.md), for anyone who can read that repository: which commit, since when, and how
// it ended. It's the operator's choice (`deploysRepo`, or `--deploys-repo`), and it's made with git's own
// credential for the instance, so deploying needs no other token: one that can't write deployments
// there is said, and nothing more.
//
// Recording never fails a deploy and never holds it long: each call has 10 seconds, and what goes wrong is a
// line of output. What's recorded can be public, so it names Workers and the check that failed and
// never quotes an answer.
//
// A deploy ends in many places (every `fail`, a crash), so its end is recorded as the process exits,
// where every one of them passes. Nothing asynchronous runs then, so a child makes the calls: this file,
// run with what to send on its standard input (a token in its arguments could be read by others).
// A deploy killed outright records no end and stays in_progress: `--resume` finds it and ends it.
import { spawnSync } from "node:child_process";

/** Which deploy, and where it's recorded. */
export interface Target {
  /** `https://<host>`. */
  readonly origin: string;
  readonly token: string;
  readonly repo: string;
  /** The whole commit id. */
  readonly sha: string;
  readonly environment: "production" | "staging";
  readonly description: string;
  /** Whether it deploys every Worker. One that doesn't leaves the earlier deployment active beside it. */
  readonly whole: boolean;
}

/** How it ended. */
export interface Ending {
  readonly state: "success" | "failure" | "error";
  readonly description: string;
}

/** GitHub's limit on a status's description, and githost's. */
const MAX_DESCRIPTION = 140;

export const ENDINGS = {
  untouched: {
    state: "error",
    description: "Stopped before any Worker was uploaded",
  },
  partway: {
    state: "failure",
    description:
      "Stopped partway: some Workers may be on this commit, some not",
  },
  unchecked: {
    state: "failure",
    description: "Live, but the checks after it didn't all pass",
  },
} as const satisfies Record<string, Ending>;

/** The end of a deploy that's live and held, saying only what was checked: pushes need a check repository. */
export const heldEnding = (pushChecked: boolean): Ending => ({
  state: "success",
  description: pushChecked
    ? "Live. Sign-in held, and a push and MCP worked"
    : "Live. Sign-in held; pushing wasn't checked",
});

/** The end of a deploy that was rolled back, naming any Worker that stayed on it. */
export function rolledBackEnding({
  wentBack,
  stayed,
}: {
  readonly wentBack: readonly string[];
  readonly stayed: readonly string[];
}): Ending {
  const description =
    stayed.length === 0
      ? "Rolled back: sign-in stopped working"
      : wentBack.length === 0
        ? "Live, and sign-in stopped working: it couldn't be rolled back"
        : `Sign-in stopped working. Rolled back, except ${stayed.join(", ")}, still on this commit`;
  return {
    state: "failure",
    description: description.slice(0, MAX_DESCRIPTION),
  };
}

type Answer = { readonly body: unknown } | { readonly problem: string };

async function call(
  t: Target,
  method: "GET" | "POST",
  path: string,
  body?: object,
): Promise<Answer> {
  try {
    const r = await fetch(`${t.origin}/api/v3/repos/${t.repo}/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${t.token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "githost-selfhost-deploy",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await r.text();
    if (!r.ok) {
      let said = text;
      try {
        said = String((JSON.parse(text) as { message?: unknown }).message);
      } catch {
        // Not JSON: what it is says enough.
      }
      return { problem: `HTTP ${r.status}: ${said.slice(0, 200)}` };
    }
    return { body: JSON.parse(text) as unknown };
  } catch (e) {
    return { problem: `no answer: ${(e as Error).message}` };
  }
}

const idOf = (body: unknown): number | undefined => {
  const id = (body as { id?: unknown } | null | undefined)?.id;
  return typeof id === "number" ? id : undefined;
};

/** What became of a record: the deployment's id once it has one, and a line for the deploy's output. */
export interface Recorded {
  readonly id: number | undefined;
  readonly line: string;
}

async function create(t: Target): Promise<Recorded> {
  const r = await call(t, "POST", "deployments", {
    ref: t.sha,
    environment: t.environment,
    description: t.description,
    // The deploy makes its own checks: a commit status still pending is no reason to leave it out.
    required_contexts: [],
    auto_merge: false,
  });
  if ("problem" in r) return { id: undefined, line: r.problem };
  const id = idOf(r.body);
  return { id, line: id === undefined ? "its answer named no deployment" : "" };
}

/** Records that the deploy began. */
export async function begin(t: Target): Promise<Recorded> {
  const made = await create(t);
  if (made.id === undefined)
    return {
      id: undefined,
      line: `not recorded on ${t.repo} yet (${made.line}); it's tried again at the end`,
    };
  const r = await call(t, "POST", `deployments/${made.id}/statuses`, {
    state: "in_progress",
    environment_url: t.origin,
  });
  return {
    id: made.id,
    line:
      "problem" in r
        ? `deployment ${made.id} on ${t.repo}, but not that it's under way (${r.problem})`
        : `recorded on ${t.repo} as deployment ${made.id}`,
  };
}

/** The deployment a cut deploy of this commit began, for `--resume` to end; undefined when there's none. */
export async function find(t: Target): Promise<number | undefined> {
  const r = await call(
    t,
    "GET",
    `deployments?sha=${t.sha}&environment=${t.environment}&per_page=1`,
  );
  return "problem" in r || !Array.isArray(r.body) ? undefined : idOf(r.body[0]);
}

/** Records how it ended, making the deployment first when the start couldn't. */
export async function end(
  t: Target,
  id: number | undefined,
  ending: Ending,
): Promise<string> {
  const made = id === undefined ? await create(t) : { id, line: "" };
  if (made.id === undefined) return `not recorded on ${t.repo}: ${made.line}`;
  const r = await call(t, "POST", `deployments/${made.id}/statuses`, {
    ...ending,
    environment_url: t.origin,
    auto_inactive: t.whole,
  });
  return "problem" in r
    ? `deployment ${made.id} on ${t.repo}: its end wasn't recorded (${r.problem})`
    : `deployment ${made.id} on ${t.repo}: ${ending.state}, ${ending.description}`;
}

/** `end`, from a process that's exiting: a child makes the calls, and this waits for it. */
export function endAtExit(
  t: Target,
  id: number | undefined,
  ending: Ending,
): string {
  const r = spawnSync(process.execPath, [import.meta.filename], {
    input: JSON.stringify({ t, id, ending }),
    encoding: "utf8",
    timeout: 25_000,
  });
  return r.status === 0 && r.stdout !== ""
    ? r.stdout
    : `deployment on ${t.repo}: its end wasn't recorded (the recorder ${r.error !== undefined ? `failed: ${r.error.message}` : `exited ${String(r.status)}`})`;
}

if (import.meta.main) {
  let input = "";
  for await (const chunk of process.stdin) input += String(chunk);
  const { t, id, ending } = JSON.parse(input) as {
    t: Target;
    id?: number;
    ending: Ending;
  };
  process.stdout.write(await end(t, id, ending));
}
