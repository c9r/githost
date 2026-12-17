// How `pnpm selfhost` talks to Cloudflare: through `cf`, the CLI Cloudflare maintains, run from
// the workspace's own install. Its account commands are generated from Cloudflare's API and print
// the API's `result` as JSON on stdout; a failure exits non-zero with the API's error code on
// stderr ("[10007] This Worker does not exist on your account."). The project commands, `cf build`
// and `cf deploy`, read each Worker's cloudflare.config.ts.
//
// The dry run runs this same `cf` against a stand-in for Cloudflare's API on loopback
// (scripts/selfhost/dry-api.ts, through CLOUDFLARE_API_BASE_URL), so every command is parsed,
// sent and printed by `cf` itself; only the account is pretend.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { startDryApi, type DryState, type LogEntry } from "./dry-api.ts";
import { root } from "./images.ts";
import { COMMIT_VAR } from "../../config/workers.ts";
import { INSTANCE_ENV, type Instance } from "./instance.ts";

/** What a `cf` command did. */
export interface CfResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** What a failed command said: its stderr, or its stdout when stderr is empty. */
export const said = (r: CfResult): string =>
  r.stderr.trim() !== "" ? r.stderr.trim() : r.stdout.trim();

export interface RunOptions {
  cwd?: string | undefined;
  /** Stream its output to the terminal as well as collecting it. */
  show?: boolean | undefined;
  env?: Record<string, string> | undefined;
}

/** One Worker's `cf deploy`. */
export interface Deploy {
  /** The Worker's directory, where its cloudflare.config.ts is. */
  dir: string;
  /** Its name, as the instance names it. */
  worker: string;
  /** The instance file (scripts/selfhost/instance.ts) its config reads. */
  instance: string;
  /** Deploy the Build Output already there (the web UI, built for this instance), not a new build. */
  prebuilt?: boolean | undefined;
  /** Secrets to upload with it (JSON): what this run makes or rotates, never what it keeps. */
  secretsFile?: string | undefined;
  /** The custom domain it answers on (the gateway's). */
  domain?: string | undefined;
  /** The commit it's uploaded from, kept on the version as its tag (scripts/selfhost/serving.ts). */
  tag?: string | undefined;
}

/** What `pnpm selfhost` needs of `cf`: the operator's account, or the dry run's pretend one. */
export interface Cf {
  dryRun: boolean;
  setAccount(id: string): void;
  run(args: string[], opts?: RunOptions): Promise<CfResult>;
  /** `cf deploy --mode production`; the dry run's builds and checks, and uploads nothing. */
  deploy(d: Deploy): Promise<CfResult>;
}

/** The arguments of a deploy, and the environment its config reads. */
export function deployArgs(d: Deploy): { args: string[]; opts: RunOptions } {
  return {
    args: [
      "deploy",
      "--mode",
      "production",
      ...(d.prebuilt === true ? ["--prebuilt"] : []),
      ...(d.secretsFile !== undefined ? ["--secrets-file", d.secretsFile] : []),
      ...(d.tag !== undefined ? ["--tag", d.tag] : []),
    ],
    // The tag again as a plain var (config/workers.ts COMMIT_VAR), which outlives the tag.
    opts: {
      cwd: d.dir,
      env: {
        [INSTANCE_ENV]: d.instance,
        ...(d.tag !== undefined ? { [COMMIT_VAR]: d.tag } : {}),
      },
    },
  };
}

/** The workspace's `cf` (a dependency of the Workers' packages). */
export function cfBin(): string {
  const req = createRequire(join(root, "apps/api/package.json"));
  const pkgPath = req.resolve("cf/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    bin: string | Record<string, string>;
  };
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin.cf;
  if (bin === undefined) throw new Error(`${pkgPath} names no cf binary`);
  return join(dirname(pkgPath), bin);
}

/** Run `cf` with `args`. `env` is added to the process's own. */
export function spawnCf(
  args: string[],
  { cwd = root, show = false, env = {} }: RunOptions = {},
): Promise<CfResult> {
  return new Promise<CfResult>((resolve, reject) => {
    const c = spawn(process.execPath, [cfBin(), ...args], {
      cwd,
      env: {
        ...process.env,
        // No telemetry from cf or the wrangler it builds with. With no terminal, cf asks nothing:
        // a question with a default takes it, and one without fails.
        CF_SEND_TELEMETRY: "false",
        ASTRO_TELEMETRY_DISABLED: "1",
        WRANGLER_SEND_METRICS: "false",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      if (show) process.stdout.write(d);
    });
    c.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
      if (show) process.stderr.write(d);
    });
    c.on("error", reject);
    c.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * cf's sign-in profile for githost: CLOUDFLARE_AUTH_PROFILE's value, or `githost`. cf's default
 * profile is shared by everything on the machine, and an operator with several Cloudflare
 * accounts keeps githost's sign-in apart: `cf auth create githost`.
 */
export function authProfile(): string {
  const p = process.env.CLOUDFLARE_AUTH_PROFILE;
  return p !== undefined && p !== "" ? p : "githost";
}

/**
 * `cf` against the operator's account, signed in through `profile` (every call, the checks and
 * the deploys alike). `accountId` pins the account, so `cf` never asks.
 */
export function realCf({
  accountId,
  profile = authProfile(),
}: { accountId?: string | undefined; profile?: string } = {}): Cf {
  const run = (args: string[], opts: RunOptions = {}) =>
    spawnCf(args, {
      ...opts,
      env: {
        CLOUDFLARE_AUTH_PROFILE: profile,
        ...(accountId !== undefined
          ? { CLOUDFLARE_ACCOUNT_ID: accountId }
          : {}),
        ...opts.env,
      },
    });
  return {
    dryRun: false,
    setAccount(id: string) {
      accountId = id;
    },
    run,
    deploy(d) {
      const { args, opts } = deployArgs(d);
      return run(args, { ...opts, show: true });
    },
  };
}

/**
 * The dry run's `cf`: the real one, against the API stand-in (scripts/selfhost/dry-api.ts) and
 * its pretend account. A deploy is `cf deploy --dry-run`, which builds and checks the Worker and
 * sends nothing; the stand-in then records what a deploy would leave behind (the Worker, its
 * secrets, its custom domain's DNS record), and refuses as Cloudflare would a declared secret the
 * Worker neither has nor is given.
 *
 * With `check` false (the selfhost suite's quick runs), a deploy runs no `cf`: it's recorded as
 * if checked, with the secrets the instance file declares for the gateway.
 */
export async function dryCf({
  stateFile,
  accountId,
  check = true,
}: {
  stateFile?: string | undefined;
  accountId?: string | undefined;
  check?: boolean;
}): Promise<
  Cf & { log: LogEntry[]; state: DryState; close: () => Promise<void> }
> {
  const api = await startDryApi({ stateFile, accountId });
  const env = {
    CLOUDFLARE_API_BASE_URL: api.base,
    CLOUDFLARE_API_TOKEN: "dry-run",
    CLOUDFLARE_ACCOUNT_ID: api.state.account.id,
  };
  const run = (args: string[], opts: RunOptions = {}) =>
    spawnCf(args, { ...opts, env: { ...env, ...opts.env } });
  return {
    dryRun: true,
    log: api.log,
    state: api.state,
    close: api.close,
    setAccount() {},
    run,
    async deploy(d) {
      const { args, opts } = deployArgs(d);
      api.log.push({
        args: ["cf", ...args, "--dry-run"],
        effect: "deploy",
        worker: d.worker,
        instance: basename(d.instance),
      });
      const r = check
        ? await run([...args, "--dry-run"], opts)
        : { code: 0, stdout: "", stderr: "" };
      if (r.code !== 0) return r;
      const declared = check
        ? declaredSecrets(r.stdout)
        : instanceSecrets(d.instance, d.worker);
      const given =
        d.secretsFile !== undefined
          ? Object.keys(
              JSON.parse(readFileSync(d.secretsFile, "utf8")) as object,
            )
          : [];
      const w = api.state.workers[d.worker];
      const missing = declared.filter(
        (s) => !given.includes(s) && !(w?.secrets ?? []).includes(s),
      );
      if (missing.length > 0)
        return {
          code: 1,
          stdout: r.stdout,
          stderr: `The following required secrets have not been set: ${missing.join(", ")}\n${w === undefined ? "This Worker does not exist yet, so secrets cannot be set in advance.\n" : ""}`,
        };
      const worker = (api.state.workers[d.worker] ??= { secrets: [] });
      for (const s of given)
        if (!worker.secrets.includes(s)) worker.secrets.push(s);
      worker.deploys = (worker.deploys ?? 0) + 1;
      if (d.domain !== undefined)
        ((api.state.dns ??= {}).records ??= {})[d.domain] = [
          "AAAA 100:: (a Workers custom domain)",
        ];
      api.save();
      return r;
    },
  };
}

/** The secrets an instance file declares for a Worker, by its name. */
function instanceSecrets(instanceFile: string, worker: string): string[] {
  const i = JSON.parse(readFileSync(instanceFile, "utf8")) as Instance;
  const w = Object.values(i.workers ?? {}).find((x) => x.name === worker);
  return [...(w?.resources.secrets ?? [])];
}

/**
 * The secrets a `cf deploy` declares, from the bindings table it prints
 * (`env.INTERNAL_SECRET ("(hidden)")   Secret`).
 */
export function declaredSecrets(deployOutput: string): string[] {
  return [
    ...deployOutput.matchAll(
      /env\.([A-Za-z_][A-Za-z0-9_]*) \("\(hidden\)"\)\s+Secret\b/g,
    ),
  ].map((m) => m[1] ?? "");
}

/** The API error codes a failed command printed ("[10007] …"). */
export function errorCodes(r: CfResult): number[] {
  return [...(r.stderr + r.stdout).matchAll(/\[(\d{4,5})\]/g)].map((m) =>
    Number(m[1]),
  );
}

/**
 * Did a command fail because the thing it asked about doesn't exist? Cloudflare's codes: 7404 (a
 * D1 database), 10006 (a bucket), 10007 (a Worker, or an object's key), 11000 (a queue); and
 * any 404 the CLI reports.
 */
export function isNotFound(r: CfResult): boolean {
  if (r.code === 0) return false;
  const codes = errorCodes(r);
  return (
    codes.some((c) => [7404, 10006, 10007, 11000].includes(c)) ||
    /404 Not Found|does not exist/i.test(r.stderr + r.stdout)
  );
}

/** A command's JSON output, typed by the caller: the API's `result`, as `cf` prints it. */
export function jsonOf<T>(r: CfResult, what: string): T {
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    throw new Error(
      `${what}: \`cf\` printed something that isn't JSON:\n${r.stdout.slice(0, 300)}`,
    );
  }
}
