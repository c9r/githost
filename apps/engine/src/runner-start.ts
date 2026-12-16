// What a CI runner's Container starts with (RunnerDomain), apart from the Durable Object so a test
// can read it.
//
// A job has the internet, as on GitHub: the Container's, and the runner's own sandbox's where
// bubblewrap starts, which cuts each job off unless GITHOST_RUNNER_NETWORK is 1 (crates/runner
// main.rs). The Container binds nothing, and what its runner calls githost for is RunnerEgress's to
// allow. Each job is a user of its own, to keep the runner's environment and memory from it; whether
// that holds in a deployed Container isn't proven. Cloudflare's docs say every process there has
// root's capabilities, whatever its user (docs/using/ci.md, Isolation).
import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import { RUNNER_EGRESS_HOST } from "./runner-egress.ts";

/** 1 vCPU, 6 GiB, 12 GB disk: a workspace, a toolchain cache, and the job's own processes (main's). */
const INSTANCE = "standard-2";

/**
 * A runner is stopped when RunnerDomain has heard nothing for this long (main's RUNNER_IDLE_MS default).
 * What runs inside a Container doesn't count as activity, so a job longer than this would be cut off:
 * RunnerEgress tells it of each of its runner's own calls that githost accepted (heard), and while a
 * step's command runs that's at least one every 30 s (crates/runner main.rs `heartbeat`).
 * The heartbeat is the job's own thread, so it stops during what the runner does itself: a checkout,
 * or a cache's or artifact's download and unpacking. A call to githost ends within 2 minutes, but a
 * checkout has no limit, so one of over five minutes is still cut off unless another job of the
 * dispatch is being heard. The runner has to beat beside that work for it not to be.
 */
const RUNNER_IDLE_MS = 5 * 60_000;

/**
 * The secret one dispatch's Container takes at its door, derived from RUNNER_SECRET, which no
 * Container holds: read by a job, it would open no other dispatch's runner (main's dispatchtoken.ts
 * runnerSecret).
 */
async function runnerSecret(secret: string, dispatch: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`githost-runner/${dispatch}`),
  );
  return [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** `gateway`: the instance's public origin, which a job's GITHUB_SERVER_URL says. */
async function runnerStart(of: {
  image: string | undefined;
  secret: string;
  dispatch: string;
  gateway: string;
}): Promise<ContainerStartupOptions> {
  return {
    ...(of.image !== undefined ? { image: of.image } : {}),
    instance: INSTANCE,
    env: {
      GITHOST_RUNNER_SECRET: await runnerSecret(of.secret, of.dispatch),
      GITHOST_GATEWAY: `http://${RUNNER_EGRESS_HOST}`,
      GITHOST_PUBLIC_URL: of.gateway,
      GITHOST_RUNNER_NETWORK: "1",
    },
  };
}

/**
 * The longest one job may take here: GitHub's six hours (`timeout-minutes` ends it sooner, in the
 * runner), with room for its start and, once cancelled, its `always()` steps.
 */
const JOB_LIMIT_MS = (6 * 60 + 30) * 60_000;

/**
 * A Container for one job (JobDomain), which may be root in it: its runner takes that one job and
 * keeps nothing from it. `door`: whose door secret it takes.
 */
async function jobStart(of: {
  image: string | undefined;
  secret: string;
  door: string;
  gateway: string;
}): Promise<ContainerStartupOptions> {
  const start = await runnerStart({ ...of, dispatch: of.door });
  return {
    ...start,
    env: { ...start.env, GITHOST_RUNNER_ISOLATION: "job" },
  };
}

export { JOB_LIMIT_MS, RUNNER_IDLE_MS, jobStart, runnerSecret, runnerStart };
