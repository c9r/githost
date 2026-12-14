// How `pnpm selfhost` talks to Cloudflare: through wrangler, the CLI Cloudflare maintains, never
// its API directly. Two implementations of one interface:
//
// - realWrangler: runs the workspace's own wrangler (apps/gateway/node_modules/wrangler).
// - recordingWrangler (--dry-run): a stand-in for wrangler's account commands (whoami, d1, r2,
//   queues, secret list, containers registries credentials). It keeps a pretend account in a JSON
//   file, answers in wrangler's own output formats, and records every command. `deploy` it hands to
//   the real wrangler with --dry-run, so the generated configuration is built and checked by
//   wrangler itself; nothing is uploaded.
//
// `run(args, { cwd, input, show })` resolves to { code, stdout, stderr }. With `show`, output also
// streams to the terminal.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { root } from "./images.ts";
import { parseJsonc } from "./jsonc.ts";
import type { Lookup } from "./preflight.ts";

/** What a wrangler command did. */
export interface WranglerResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** What a failed command said: its stderr, or its stdout when stderr is empty. */
export const said = (r: WranglerResult): string =>
  r.stderr !== "" ? r.stderr : r.stdout;

export interface RunOptions {
  cwd?: string;
  input?: string;
  show?: boolean;
  env?: Record<string, string>;
}

/** What `pnpm selfhost` needs of wrangler: the real one and the dry run's stand-in both answer it. */
export interface Wrangler {
  dryRun: boolean;
  /** Every command, in the stand-in only. */
  log?: LogEntry[];
  setAccount(id: string): void;
  run(args: string[], opts?: RunOptions): Promise<WranglerResult>;
  api(method: string, path: string, body?: unknown): Promise<unknown>;
}

/** One recorded command of the stand-in. */
export interface LogEntry {
  args: string[];
  effect: "read" | "create" | "write" | "migrate" | "delete" | "deploy";
}

/** The pretend account's contents. */
export interface DryState {
  account: { id: string; name: string };
  d1: {
    uuid: string;
    name: string;
    created: string;
    replication?: string;
    /** Rows of its `accounts` table, for `d1 execute` (tests seed them). */
    accounts?: { login: string; type: string }[];
    /**
     * A directory still in the Registry DO (tests seed it): its accounts table but no storage epoch
     * (scripts/selfhost/epoch.ts). Absent: D1's from the start.
     */
    registry?: boolean;
    /** Migration files applied by `d1 migrations apply`, in order. */
    migrated?: number;
  }[];
  r2: Record<
    string,
    {
      created: string;
      lifecycle: { id: string; prefix: string; action: string }[];
      objects?: Record<string, string>;
    }
  >;
  queues: string[];
  workers: Record<string, { secrets: string[]; deploys?: number }>;
  /** R2 isn't enabled on the account: every r2 command fails as Cloudflare's does (code 10042). Tests set it. */
  r2Disabled?: boolean;
  /** Public DNS, for the preflight (scripts/selfhost/preflight.ts). A deploy adds its custom domains' records. */
  dns?: {
    /** What each name answers with ("A 192.0.2.1"). A "*.example.com" entry answers every name under it that has none. */
    records?: Record<string, string[]>;
    /** Zones and their nameservers. Left out, every two-label domain (example.com) is a zone on Cloudflare's. */
    zones?: Record<string, string[]>;
  };
}

export const WRANGLER = join(
  root,
  "apps/gateway/node_modules/wrangler/bin/wrangler.js",
);

function spawnWrangler(
  args: string[],
  { cwd = root, input, show = false, env = {} }: RunOptions = {},
): Promise<WranglerResult> {
  return new Promise<WranglerResult>((resolve, reject) => {
    const c = spawn(process.execPath, [WRANGLER, ...args], {
      cwd,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    c.stdout.on(
      "data",
      (d: Buffer) => ((stdout += d), show && process.stdout.write(d)),
    );
    c.stderr.on(
      "data",
      (d: Buffer) => ((stderr += d), show && process.stderr.write(d)),
    );
    c.on("error", reject);
    c.on("close", (code) => resolve({ code, stdout, stderr }));
    c.stdin.end(input ?? "");
  });
}

/** wrangler against the operator's account. `accountId` pins it so wrangler never asks. */
export function realWrangler({
  accountId,
}: { accountId?: string | undefined } = {}): Wrangler {
  const run = (args: string[], opts: RunOptions = {}) =>
    spawnWrangler(args, {
      ...opts,
      env: accountId !== undefined ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {},
    });
  return {
    dryRun: false,
    setAccount(id: string) {
      accountId = id;
    },
    run,
    /**
     * One call to Cloudflare's API with wrangler's own credentials (`wrangler auth token`), for the
     * one setting wrangler has no command for (D1 read replication). Path is under /client/v4.
     */
    async api(method: string, path: string, body?: unknown) {
      const t = await run(["auth", "token", "--json"]);
      if (t.code !== 0) throw new Error(`wrangler auth token: ${said(t)}`);
      const cred = JSON.parse(t.stdout) as {
        type?: string;
        key?: string;
        email?: string;
        token?: string;
      };
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (cred.type === "api_key")
        Object.assign(headers, {
          "x-auth-key": cred.key,
          "x-auth-email": cred.email,
        });
      else headers.authorization = `Bearer ${cred.token}`;
      const r = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
        method,
        headers,
        body: JSON.stringify(body),
      });
      const j = (await r.json().catch(() => ({}))) as {
        success?: boolean;
        errors?: unknown;
        result?: unknown;
      };
      if (!r.ok || j.success === false)
        throw new Error(
          `${method} ${path}: ${r.status} ${JSON.stringify(j.errors ?? j)}`,
        );
      return j.result;
    },
  };
}

// ---- The stand-in ----

const notFound = (what: string, code: number): WranglerResult => ({
  code: 1,
  stdout: "",
  stderr: `✘ [ERROR] A request to the Cloudflare API (${what}) failed.\n\n  ${code === 10007 ? "This Worker does not exist on your account." : code === 10006 ? "The specified bucket does not exist." : "Queue does not exist."} [code: ${code}]\n`,
});
const ok = (stdout = ""): WranglerResult => ({ code: 0, stdout, stderr: "" });
/** `args[i]`, or a throw naming what the command left out. */
function arg(args: string[], i: number, what: string): string {
  const v = args[i];
  if (v === undefined)
    throw new Error(
      `the dry run's wrangler stand-in: ${what} missing from ${args.join(" ")}`,
    );
  return v;
}

/** The pretend account: what exists, kept in `stateFile` so a second run sees the first's. */
function loadState(stateFile: string | undefined): DryState {
  const fresh: DryState = {
    account: { id: "0123456789abcdef0123456789abcdef", name: "Dry run" },
    d1: [],
    r2: {},
    queues: [],
    workers: {},
  };
  return stateFile !== undefined && existsSync(stateFile)
    ? (JSON.parse(readFileSync(stateFile, "utf8")) as DryState)
    : fresh;
}

/**
 * A recording stand-in for wrangler's account commands. `log` collects
 * `{ args, effect }`, where effect is "read", "create", "write" (an object put), "migrate" (`d1 migrations apply`), "delete" or "deploy".
 */
export function recordingWrangler({
  stateFile,
  registryHost,
  accountId,
}: {
  stateFile?: string | undefined;
  registryHost?: string | undefined;
  accountId?: string | undefined;
} = {}): Wrangler & {
  log: LogEntry[];
  state: DryState;
} {
  const state = loadState(stateFile);
  if (accountId !== undefined) state.account.id = accountId;
  const log: LogEntry[] = [];
  const save = () => {
    if (stateFile !== undefined && stateFile !== "")
      writeFileSync(stateFile, JSON.stringify(state, null, 2));
  };
  const workerName = (args: string[], cwd: string): string => {
    const i = args.findIndex((a) => a === "-c" || a === "--config");
    const n = args.indexOf("--name");
    if (n >= 0) return arg(args, n + 1, "the --name value");
    return parseJsonc<{ name: string }>(
      readFileSync(join(cwd, arg(args, i + 1, "the config path")), "utf8"),
    ).name;
  };

  async function run(
    args: string[],
    opts: RunOptions = {},
  ): Promise<WranglerResult> {
    const cwd = opts.cwd ?? root;
    const a = args.filter(
      (x) => x !== "--json" && x !== "-y" && x !== "--force",
    );
    const json = args.includes("--json");
    const rec = (effect: LogEntry["effect"]) => log.push({ args, effect });
    const [c0, c1, c2] = a;
    if (c0 === "r2" && state.r2Disabled === true) {
      rec("read");
      return {
        code: 1,
        stdout: "",
        stderr: `✘ [ERROR] A request to the Cloudflare API (/accounts/${state.account.id}/r2/buckets) failed.\n\n  Please enable R2 through the Cloudflare Dashboard. [code: 10042]\n`,
      };
    }
    if (c0 === "r2" && c1 === "bucket" && c2 === "list") {
      rec("read");
      return ok(
        `Listing buckets...\n${Object.entries(state.r2)
          .map(
            ([name, b]) =>
              `name:           ${name}\ncreation_date:  ${b.created}\n`,
          )
          .join("\n")}`,
      );
    }
    if (c0 === "whoami") {
      rec("read");
      return ok(
        JSON.stringify({
          loggedIn: true,
          authType: "OAuth Token",
          email: "operator@example.com",
          accounts: [state.account],
        }),
      );
    }
    if (c0 === "d1" && c1 === "list") {
      rec("read");
      return ok(
        JSON.stringify(
          state.d1.map((d) => ({
            uuid: d.uuid,
            name: d.name,
            created_at: d.created,
            version: "production",
          })),
        ),
      );
    }
    if (c0 === "d1" && c1 === "create") {
      rec("create");
      const d = {
        uuid: randomUUID(),
        name: arg(a, 2, "the database name"),
        created: new Date().toISOString(),
      };
      state.d1.push(d);
      save();
      return ok(
        `✅ Successfully created DB '${c2}'\n{\n  "d1_databases": [\n    {\n      "binding": "DB",\n      "database_name": "${c2}",\n      "database_id": "${d.uuid}"\n    }\n  ]\n}\n`,
      );
    }
    if (c0 === "d1" && c1 === "execute") {
      // Only the queries `pnpm selfhost` makes: the storage epoch's (scripts/selfhost/epoch.ts),
      // and the reserved logins' (scripts/selfhost/reserved.ts), which answers every seeded
      // account; the caller picks the reserved ones.
      rec("read");
      const d = state.d1.find((x) => x.name === c2);
      if (d === undefined)
        return notFound(
          `/accounts/${state.account.id}/d1/database/${c2}`,
          7404,
        );
      const sql = args[args.indexOf("--command") + 1] ?? "";
      const results = sql.includes("sqlite_master")
        ? d.registry === true
          ? [{ name: "accounts" }]
          : [{ name: "accounts" }, { name: "instance_meta" }]
        : sql.includes("instance_meta")
          ? [{ v: "d1" }]
          : (d.accounts ?? []);
      return ok(JSON.stringify([{ results, success: true, meta: {} }]));
    }
    if (c0 === "d1" && c1 === "migrations" && c2 === "apply") {
      const name = a[3] ?? "";
      rec("migrate");
      const d = state.d1.find((x) => x.name === name);
      if (d === undefined)
        return notFound(
          `/accounts/${state.account.id}/d1/database/${name}`,
          7404,
        );
      d.migrated = (d.migrated ?? 0) + 1;
      save();
      return ok(
        `Migrations to be applied: none pending for ${name}\n✅ ${name} is up to date`,
      );
    }
    if (c0 === "d1" && c1 === "info") {
      rec("read");
      const d = state.d1.find((x) => x.name === c2);
      if (d === undefined)
        return notFound(
          `/accounts/${state.account.id}/d1/database/${c2}`,
          7404,
        );
      return ok(
        JSON.stringify({
          uuid: d.uuid,
          name: d.name,
          created_at: d.created,
          version: "production",
          num_tables: 0,
          file_size: 0,
          read_replication: { mode: d.replication ?? "disabled" },
        }),
      );
    }
    if (c0 === "r2" && c1 === "bucket" && c2 === "info") {
      rec("read");
      const b = state.r2[arg(a, 3, "the bucket name")];
      if (b === undefined)
        return notFound(
          `/accounts/${state.account.id}/r2/buckets/${a[3]}`,
          10006,
        );
      const info = {
        name: a[3],
        created: b.created,
        location: "ENAM",
        default_storage_class: "Standard",
        object_count: "0",
        bucket_size: "0 B",
      };
      return ok(
        json
          ? JSON.stringify(info)
          : Object.entries(info)
              .map(([k, v]) => `${k}: ${v}`)
              .join("\n"),
      );
    }
    if (c0 === "r2" && c1 === "bucket" && c2 === "create") {
      rec("create");
      // A new bucket carries R2's default rule that aborts incomplete multipart uploads after 7 days.
      state.r2[arg(a, 3, "the bucket name")] = {
        created: new Date().toISOString(),
        lifecycle: [
          {
            id: "Default Multipart Abort Rule",
            prefix: "",
            action: "Abort incomplete multipart uploads after 7 days",
          },
        ],
      };
      save();
      return ok(
        `Creating bucket '${a[3]}'...\n✅ Created bucket '${a[3]}' with default storage class of Standard.\n`,
      );
    }
    if (
      c0 === "r2" &&
      c1 === "bucket" &&
      c2 === "lifecycle" &&
      a[3] === "list"
    ) {
      rec("read");
      const b = state.r2[arg(a, 4, "the bucket name")];
      if (b === undefined)
        return notFound(
          `/accounts/${state.account.id}/r2/buckets/${a[4]}/lifecycle`,
          10006,
        );
      if (b.lifecycle.length === 0)
        return ok(
          `Listing lifecycle rules for bucket '${a[4]}'...\nThere are no lifecycle rules for bucket '${a[4]}'.\n`,
        );
      const rows = b.lifecycle.map(
        (r) =>
          `name:     ${r.id}\nenabled:  Yes\nprefix:   ${r.prefix !== "" ? r.prefix : "(all prefixes)"}\naction:   ${r.action}`,
      );
      return ok(
        `Listing lifecycle rules for bucket '${a[4]}'...\n${rows.join("\n\n")}\n`,
      );
    }
    if (
      c0 === "r2" &&
      c1 === "bucket" &&
      c2 === "lifecycle" &&
      a[3] === "add"
    ) {
      rec("create");
      const [bucket, id, prefix] = [
        arg(a, 4, "the bucket name"),
        arg(a, 5, "the rule name"),
        arg(a, 6, "the prefix"),
      ];
      // wrangler's own flags: a rule expires objects, aborts incomplete multipart uploads, or both.
      const flag = (name: string): string | null =>
        a.includes(name)
          ? arg(a, a.indexOf(name) + 1, `${name}'s value`)
          : null;
      const expire = flag("--expire-days"),
        abort = flag("--abort-multipart-days");
      const actions = [
        ...(expire !== null ? [`Expire objects after ${expire} days`] : []),
        ...(abort !== null
          ? [`Abort incomplete multipart uploads after ${abort} days`]
          : []),
      ];
      if (actions.length === 0)
        throw new Error(
          "the dry run's wrangler stand-in: lifecycle add with no --expire-days or --abort-multipart-days",
        );
      const b = state.r2[bucket];
      if (b === undefined)
        throw new Error(`the dry run's wrangler stand-in: no bucket ${bucket}`);
      b.lifecycle.push({ id, prefix, action: actions.join(", ") });
      save();
      return ok(`✨ Added lifecycle rule '${id}' to bucket '${bucket}'.\n`);
    }
    if (c0 === "r2" && c1 === "object" && (c2 === "get" || c2 === "put")) {
      const [bucket = "", ...rest] = arg(a, 3, "the bucket/key path").split(
        "/",
      );
      const key = rest.join("/");
      const b = state.r2[bucket];
      if (b === undefined)
        return notFound(
          `/accounts/${state.account.id}/r2/buckets/${bucket}/objects/${key}`,
          10006,
        );
      b.objects ??= {};
      if (c2 === "get") {
        rec("read");
        if (!(key in b.objects))
          return notFound(
            `/accounts/${state.account.id}/r2/buckets/${bucket}/objects/${key}: The specified key does not exist.`,
            10007,
          );
        return ok(b.objects[key]);
      }
      rec("write");
      b.objects[key] = readFileSync(
        arg(a, a.indexOf("--file") + 1, "the --file value"),
        "utf8",
      );
      save();
      return ok(
        `Creating object "${key}" in bucket "${bucket}".\nUpload complete.\n`,
      );
    }
    if (c0 === "d1" && c1 === "delete") {
      rec("delete");
      if (!state.d1.some((d) => d.name === c2))
        return notFound(
          `/accounts/${state.account.id}/d1/database/${c2}`,
          7404,
        );
      state.d1 = state.d1.filter((d) => d.name !== c2);
      save();
      return ok(`Deleting ${c2}...\nDeleted '${c2}' successfully.\n`);
    }
    if (c0 === "queues" && c1 === "delete") {
      rec("delete");
      if (!state.queues.includes(arg(a, 2, "the queue name")))
        return notFound(
          `/accounts/${state.account.id}/queues?name=${c2}`,
          11000,
        );
      state.queues = state.queues.filter((q) => q !== c2);
      save();
      return ok(`Deleting queue ${c2}.\nDeleted queue ${c2}.\n`);
    }
    if (c0 === "queues" && c1 === "info") {
      rec("read");
      if (!state.queues.includes(arg(a, 2, "the queue name")))
        return notFound(
          `/accounts/${state.account.id}/queues?name=${c2}`,
          11000,
        );
      return ok(
        `Queue Name: ${c2}\nQueue ID: ${randomUUID().replace(/-/g, "")}\nNumber of Producers: 0\nNumber of Consumers: 0\n`,
      );
    }
    if (c0 === "queues" && c1 === "create") {
      rec("create");
      state.queues.push(arg(a, 2, "the queue name"));
      save();
      return ok(`🌀 Creating queue '${c2}'\n✅ Created queue '${c2}'.\n`);
    }
    if (c0 === "secret" && c1 === "list") {
      rec("read");
      const name = workerName(args, cwd);
      const w = state.workers[name];
      if (w === undefined)
        return notFound(
          `/accounts/${state.account.id}/workers/scripts/${name}/secrets`,
          10007,
        );
      return ok(
        JSON.stringify(
          w.secrets.map((s) => ({ name: s, type: "secret_text" })),
        ),
      );
    }
    if (c0 === "containers" && c1 === "registries" && c2 === "credentials") {
      rec("read");
      return ok(
        JSON.stringify({
          username: "v1",
          password: "dry-run-registry-password",
        }),
      );
    }
    if (c0 === "deploy") {
      rec("deploy");
      // Wrangler builds and checks the generated configuration for real; --dry-run uploads nothing.
      const res = await spawnWrangler([...args, "--dry-run"], {
        ...opts,
        env:
          registryHost !== undefined
            ? { CLOUDFLARE_CONTAINER_REGISTRY: registryHost }
            : {},
      });
      if (res.code === 0) {
        const name = workerName(args, cwd);
        const w = (state.workers[name] ??= { secrets: [] });
        const sf = args.indexOf("--secrets-file");
        if (sf >= 0)
          for (const k of Object.keys(
            JSON.parse(
              readFileSync(
                arg(args, sf + 1, "the --secrets-file value"),
                "utf8",
              ),
            ) as object,
          ))
            if (!w.secrets.includes(k)) w.secrets.push(k);
        w.deploys = (w.deploys ?? 0) + 1;
        // A custom domain gets a DNS record of its own, as on Cloudflare.
        const ci = args.findIndex((x) => x === "-c" || x === "--config");
        const { routes = [] } = parseJsonc<{
          routes?: { pattern: string; custom_domain?: boolean }[];
        }>(
          readFileSync(join(cwd, arg(args, ci + 1, "the config path")), "utf8"),
        );
        for (const r of routes)
          if (r.custom_domain === true)
            ((state.dns ??= {}).records ??= {})[r.pattern] = [
              "AAAA 100:: (a Workers custom domain)",
            ];
        save();
      }
      return res;
    }
    throw new Error(`the dry run's wrangler stand-in has no ${args.join(" ")}`);
  }
  /** The API calls the command makes beside wrangler: recorded, and applied to the pretend account. */
  async function api(
    method: string,
    path: string,
    body?: { read_replication?: { mode: string } | undefined },
  ): Promise<unknown> {
    log.push({
      args: ["api", method, path, JSON.stringify(body)],
      effect: "create",
    });
    const m = /^\/accounts\/[^/]+\/d1\/database\/([^/]+)$/.exec(path);
    const d = m === null ? undefined : state.d1.find((x) => x.uuid === m[1]);
    if (
      method !== "PUT" ||
      d === undefined ||
      body?.read_replication === undefined
    )
      throw new Error(`the dry run's API stand-in has no ${method} ${path}`);
    d.replication = body.read_replication.mode;
    save();
    return { uuid: d.uuid, read_replication: body.read_replication };
  }
  return { dryRun: true, log, state, setAccount() {}, run, api };
}

/** The dry run's DNS: answered from the pretend account (DryState.dns), never the network. */
export function dryLookup(state: DryState): Lookup {
  return {
    async records(name) {
      const records = state.dns?.records ?? {};
      return (
        records[name] ??
        records[`*.${name.split(".").slice(1).join(".")}`] ??
        []
      );
    },
    async nameservers(name) {
      const zones = state.dns?.zones;
      if (zones !== undefined) return zones[name];
      return name.split(".").length === 2
        ? ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"]
        : undefined;
    },
  };
}

/** Did a wrangler command fail because the thing it asked about doesn't exist? */
export function isNotFound(res: WranglerResult): boolean {
  return (
    res.code !== 0 &&
    /\[code: (10006|10007|11000)\]|does not exist|not found/i.test(
      res.stderr + res.stdout,
    )
  );
}
