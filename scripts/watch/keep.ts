// Keeps the watch: checks the instance every five minutes for hours, then hands over to the next run.
//
//   node scripts/watch/keep.ts
//
// GitHub's schedule can't keep the time: on 2026-12-18 it made 3 runs in 20 hours of a five-minute schedule. So one
// run of .github/workflows/watch.yml stays up and does the waiting. A job may last 6 hours, so after HAND_OVER_MS it
// starts the next run, and goes on checking until that one is up, however long it waits for a machine.
//
// Each time round, before it checks, a run looks at the others (`standing`), so that one is watching:
//   - it leaves when a newer run has been up for SETTLE_MS, whether a push, a person or this script started it:
//     long enough to have checked, so new code that fails at once doesn't take the watch's place;
//   - a run the schedule started is only there in case nobody is watching, so it leaves when anybody else is.
// Two can overlap for one check. At worst that opens two issues for one outage, and each is closed when it's over.

import {
  type Config,
  type GitHub,
  check,
  configured,
  env,
  pause,
} from "./watch.ts";

const WORKFLOW = "watch.yml";

/** A run that checks the instance is named this; a drill is named something else (the workflow's run-name). */
export const ORDINARY = "watch";

export interface Run {
  id: number;
  /** `in_progress` once it has a machine. */
  status: string;
  /** What started it: `schedule`, `push` or `workflow_dispatch`. */
  event: string;
  display_title: string;
  /** When it got a machine (ISO), or null before. */
  run_started_at?: string | null;
}

/** How long a newer run is up before an older one leaves it the watch: a round and its retries. */
export const SETTLE_MS = 7 * 60_000;

export interface Standing {
  /** Why this run should stop watching, when it should. */
  leave: string | undefined;
  /** A newer run has been started and isn't watching yet: it waits for a machine, or has only just got one. */
  nextComing: boolean;
}

/** Where run `me`, started by `event`, stands among the workflow's latest runs. */
export function standing(
  me: { id: number; event: string },
  runs: readonly Run[],
  nowMs: number,
): Standing {
  const others = runs.filter(
    (r) =>
      r.id !== me.id &&
      r.display_title === ORDINARY &&
      r.status !== "completed",
  );
  const up = others.filter(
    (r) =>
      r.status === "in_progress" &&
      nowMs - Date.parse(r.run_started_at ?? "") >= SETTLE_MS,
  );
  const watching =
    up.find((r) => r.id > me.id && r.event !== "schedule") ??
    (me.event === "schedule"
      ? up.find((r) => r.id < me.id || r.event !== "schedule")
      : undefined);
  return {
    leave:
      watching === undefined
        ? undefined
        : `run ${String(watching.id)} is watching`,
    nextComing: others.some(
      (r) => r.id > me.id && !up.includes(r) && r.event !== "schedule",
    ),
  };
}

export interface KeepOptions {
  me: { id: number; event: string };
  github: GitHub;
  repo: string;
  /** The branch the next run is started from. */
  ref: string;
  /** Checks the instance once and deals with what it saw. */
  check: () => Promise<void>;
  everyMs: number;
  handOverMs: number;
  endMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  say: (line: string) => void;
}

/** Checks until another run takes over, the workflow is turned off, or the time is up. Says which. */
export async function keep(
  o: KeepOptions,
): Promise<"left" | "off" | "time is up"> {
  const started = o.now();
  const path = `/repos/${o.repo}/actions/workflows/${WORKFLOW}`;
  const attempt = async (what: string, f: () => Promise<void>) => {
    try {
      await f();
    } catch (e) {
      // GitHub or the network failing once is no reason to stop watching: the next time round tries again.
      o.say(`${what}: ${(e as Error).message}`);
    }
  };
  for (;;) {
    const round = o.now();
    let done: "left" | "off" | undefined;
    await attempt("couldn't look at the other runs", async () => {
      const { state } = await o.github.must<{ state: string }>("GET", path);
      // Only when someone turned it off: `disabled_inactivity` is GitHub's, after 60 quiet days.
      if (state === "disabled_manually") {
        o.say("the workflow is turned off");
        done = "off";
        return;
      }
      const { workflow_runs: runs } = await o.github.must<{
        workflow_runs: Run[];
      }>("GET", `${path}/runs?per_page=50`);
      const { leave, nextComing } = standing(o.me, runs, o.now());
      if (leave !== undefined) {
        o.say(`leaving: ${leave}`);
        done = "left";
        return;
      }
      if (round - started >= o.handOverMs && !nextComing) {
        await o.github.must("POST", `${path}/dispatches`, { ref: o.ref });
        o.say("started the next run; watching until it's up");
      }
    });
    if (done !== undefined) return done;
    await attempt("the check didn't finish", o.check);
    if (o.now() - started >= o.endMs) return "time is up";
    await o.sleep(Math.max(0, round + o.everyMs - o.now()));
  }
}

const MINUTE = 60_000;

async function main(): Promise<void> {
  const cfg: Config = configured();
  const end = await keep({
    me: {
      id: Number(env("GITHUB_RUN_ID")),
      event: env("GITHUB_EVENT_NAME"),
    },
    github: cfg.github,
    repo: cfg.repo,
    ref: env("WATCH_REF", "main"),
    check: () => check(cfg),
    everyMs: 5 * MINUTE,
    // The rest of the 6 hours a job may last is for the next run to get a machine.
    handOverMs: 4 * 60 * MINUTE,
    endMs: 5 * 60 * MINUTE + 40 * MINUTE,
    now: () => Date.now(),
    sleep: pause,
    say: (line) => console.log(`${new Date().toISOString()} ${line}`),
  });
  // Nobody is watching now, until a push or the schedule starts a run.
  if (end === "time is up") {
    console.log("time is up, and no other run took over");
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
