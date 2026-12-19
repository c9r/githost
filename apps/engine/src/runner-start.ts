// What a CI job's Container starts with (JobDomain), apart from the Durable Object so a test can read
// it. The job has the internet, as on GitHub, and may be root in there: its image says it has the
// machine to itself (crates/runner's Dockerfile, GITHOST_RUNNER_ISOLATION). The Container binds
// nothing, and what its runner calls githost for is JobEgress's to allow.
import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import type * as Plan from "./plan.ts";
import { RUNNER_EGRESS_HOST } from "./runner-egress.ts";

/**
 * What a job gets when its `runs-on` names no size: 1 vCPU, 6 GiB, 12 GB disk, which holds a workspace,
 * a toolchain cache and the job's own processes (main's). A job that builds in parallel asks for more
 * (`runs-on: [githost, standard-4]`): on one core, githost's own gate spent 9 minutes building.
 */
const DEFAULT_INSTANCE: Plan.Instance = "standard-2";

const INSTANCES: readonly Plan.Instance[] = [
  "standard-1",
  "standard-2",
  "standard-3",
  "standard-4",
];

const isInstance = (v: unknown): v is Plan.Instance =>
  INSTANCES.some((i) => i === v);

/** A size as it arrives from repo, untyped: one githost has, or undefined for the default. */
function instanceOf(v: unknown): Plan.Instance | undefined {
  return isInstance(v) ? v : undefined;
}

/**
 * A job's Container is stopped when JobDomain has heard nothing for this long: what runs inside one
 * doesn't count as activity. JobEgress tells it of each of the job's own calls that githost accepted,
 * and the runner makes one at least every minute, whether a step's command runs or the runner itself
 * is at work (a large checkout, a cache to unpack; crates/runner main.rs `heartbeat`).
 */
const RUNNER_IDLE_MS = 5 * 60_000;

/**
 * The secret one job's Container takes at its door (`door`: the job's), derived from RUNNER_SECRET,
 * which no Container holds: read by its job, it opens no other's.
 */
async function runnerSecret(secret: string, door: string): Promise<string> {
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
    // A label inside every job's door secret, not the program's name (crates/runner is githost-job-runner
    // now): changed, it would change the secret of every job running as it deploys.
    enc.encode(`githost-runner/${door}`),
  );
  return [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The longest one job may take here: GitHub's six hours (`timeout-minutes` ends it sooner, in the
 * runner), with room for its start and, once cancelled, its `always()` steps.
 */
const JOB_LIMIT_MS = (6 * 60 + 30) * 60_000;

/**
 * How a job's Container starts. `door`: whose door secret it takes. `env`: what its saved keys need, the
 * variables by which programs trust the key door (agent-keys.ts TRUST_ENV); none adds nothing.
 */
async function jobStart(of: {
  image: string | undefined;
  secret: string;
  door: string;
  instance: Plan.Instance | undefined;
  env?: Readonly<Record<string, string>>;
}): Promise<ContainerStartupOptions> {
  const trust = of.env ?? {};
  const names = Object.keys(trust);
  return {
    ...(of.image !== undefined ? { image: of.image } : {}),
    instance: of.instance ?? DEFAULT_INSTANCE,
    env: {
      GITHOST_RUNNER_SECRET: await runnerSecret(of.secret, of.door),
      GITHOST_GATEWAY: `http://${RUNNER_EGRESS_HOST}`,
      GITHOST_RUNNER_NETWORK: "1",
      ...(names.length === 0
        ? {}
        : {
            ...trust,
            // trust-intercept.sh adds the key door's certificate as the Container starts.
            GITHOST_INTERCEPT: "1",
            // The runner passes these on to each step (crates/runner job.rs passed_env).
            GITHOST_PASS_ENV: names.join(" "),
          }),
    },
  };
}

export {
  DEFAULT_INSTANCE,
  JOB_LIMIT_MS,
  RUNNER_IDLE_MS,
  instanceOf,
  jobStart,
  runnerSecret,
};
