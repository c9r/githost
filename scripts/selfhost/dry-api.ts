// The dry run's Cloudflare: a stand-in for the slice of Cloudflare's API that `pnpm selfhost`
// uses, on loopback. The real `cf` talks to it through CLOUDFLARE_API_BASE_URL (scripts/selfhost/
// cf.ts dryCf), so every command is parsed, sent and printed by `cf` itself, in its own formats.
//
// The pretend account lives in a JSON file (DryState), so a second dry run sees what the first
// made. Each pretend D1 database is a real SQLite file beside it: `cf d1 migrations apply` and
// the queries `pnpm selfhost` makes run for real. Every request is logged with its effect.
//
// Answers follow Cloudflare's envelope ({ success, errors, messages, result }) and its error codes:
// 7404 (no such D1 database), 7500 (a SQL error), 10006 (no such bucket), 10007 (no such Worker or
// object), 10042 (R2 isn't enabled), 11000 (no such queue).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { LifecycleRule } from "./lifecycle.ts";
import type { Lookup } from "./preflight.ts";

/** The pretend account's contents. */
export interface DryState {
  account: { id: string; name: string };
  d1: {
    uuid: string;
    name: string;
    created: string;
    replication?: string;
    /** SQL run once when the database's file is first made (tests seed tables with it). */
    seed?: string[];
  }[];
  r2: Record<
    string,
    {
      created: string;
      lifecycle: LifecycleRule[];
      objects?: Record<string, string>;
    }
  >;
  queues: string[];
  workers: Record<string, { secrets: string[]; deploys?: number }>;
  /** Account API tokens. `value` is what Cloudflare shows once, on creation. */
  tokens?: { id: string; name: string; value: string; policies: unknown }[];
  /** Zones on another account: the login reaches none of them (tests set it). */
  otherZones?: string[];
  /** R2 isn't enabled on the account: every R2 call fails as Cloudflare's does (10042). Tests set it. */
  r2Disabled?: boolean;
  /** Public DNS, for the preflight (scripts/selfhost/preflight.ts). A deploy adds its custom domain's record. */
  dns?: {
    /** What each name answers with ("A 192.0.2.1"). A "*.example.com" entry answers every name under it that has none. */
    records?: Record<string, string[]>;
    /** Zones and their nameservers. Left out, every two-label domain (example.com) is a zone on Cloudflare's. */
    zones?: Record<string, string[]>;
  };
}

/** One request the stand-in answered. */
export interface LogEntry {
  /** "GET /d1/database", "cf deploy …": the path under the account, or the command. */
  args: string[];
  effect: "read" | "create" | "write" | "delete" | "deploy";
  /** A deploy's Worker, and the instance file its config read (its name only). */
  worker?: string;
  instance?: string;
}

/** R2's own rule on a new bucket: incomplete multipart uploads are aborted after 7 days. */
export const DEFAULT_ABORT_RULE: LifecycleRule = {
  id: "Default Multipart Abort Rule",
  enabled: true,
  conditions: {},
  abortMultipartUploadsTransition: {
    condition: { type: "Age", maxAge: 7 * 86400 },
  },
};

/** A fresh pretend account, or the one `stateFile` holds. */
export function loadState(stateFile: string | undefined): DryState {
  if (stateFile !== undefined && existsSync(stateFile))
    return JSON.parse(readFileSync(stateFile, "utf8")) as DryState;
  return {
    account: { id: "0123456789abcdef0123456789abcdef", name: "Dry run" },
    d1: [],
    r2: {},
    queues: [],
    workers: {},
  };
}

/** A queue's id: Cloudflare's are 32 hex digits; the stand-in derives one from the name. */
export const queueId = (name: string): string =>
  createHash("sha256").update(name).digest("hex").slice(0, 32);

class ApiError extends Error {
  readonly status: number;
  readonly code: number;
  constructor(status: number, code: number, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notFound = (code: number, message: string) =>
  new ApiError(404, code, message);

/** Start the stand-in. `base` is what CLOUDFLARE_API_BASE_URL takes. */
export async function startDryApi({
  stateFile,
  accountId,
}: {
  stateFile?: string | undefined;
  accountId?: string | undefined;
}): Promise<{
  base: string;
  state: DryState;
  log: LogEntry[];
  save(): void;
  close: () => Promise<void>;
}> {
  const state = loadState(stateFile);
  if (accountId !== undefined) state.account.id = accountId;
  const log: LogEntry[] = [];
  const save = () => {
    if (stateFile !== undefined && stateFile !== "")
      writeFileSync(stateFile, JSON.stringify(state, null, 2));
  };
  const dbs = new Map<string, DatabaseSync>();
  const database = (uuid: string): DatabaseSync => {
    const open = dbs.get(uuid);
    if (open !== undefined) return open;
    const d = state.d1.find((x) => x.uuid === uuid);
    if (d === undefined)
      throw notFound(7404, `The database ${uuid} could not be found`);
    let path = ":memory:";
    if (stateFile !== undefined && stateFile !== "") {
      mkdirSync(`${stateFile}.d1`, { recursive: true });
      path = join(`${stateFile}.d1`, `${uuid}.sqlite`);
    }
    const fresh = path === ":memory:" || !existsSync(path);
    const db = new DatabaseSync(path);
    if (fresh) for (const s of d.seed ?? []) db.exec(s);
    dbs.set(uuid, db);
    return db;
  };

  const handle = (
    method: string,
    path: string,
    query: URLSearchParams,
    body: string,
  ): { result: unknown; raw?: string; info?: unknown } => {
    const rec = (effect: LogEntry["effect"]) =>
      log.push({ args: [method, path], effect });
    const json = <T>(): T => JSON.parse(body === "" ? "{}" : body) as T;
    // whoami
    if (path === "/user/tokens/verify")
      return { result: { id: "dry-run", status: "active" } };
    if (path === "/user")
      return { result: { id: "dry-run", email: "operator@example.com" } };
    if (path === "/accounts") return { result: [state.account], info: page(1) };
    // Zones the login reaches: a dns.zones entry, or any two-label domain when there are none,
    // unless it's one of otherZones (another account's, which this login can't see).
    if (path === "/zones") {
      const name = query.get("name") ?? "";
      const zones = state.dns?.zones;
      const ours =
        !(state.otherZones ?? []).includes(name) &&
        (zones !== undefined ? name in zones : name.split(".").length === 2);
      const result = ours
        ? [
            {
              id: queueId(`zone ${name}`),
              name,
              status: "active",
              account: state.account,
            },
          ]
        : [];
      return { result, info: page(result.length) };
    }
    if (path === "/memberships")
      return {
        result: [{ id: "m", status: "accepted", account: state.account }],
        info: page(1),
      };
    const prefix = `/accounts/${state.account.id}`;
    if (!path.startsWith(prefix + "/"))
      throw notFound(10000, `no account at ${path}`);
    const p = path.slice(prefix.length);
    const seg = p.split("/").slice(1).map(decodeURIComponent);

    // D1
    if (seg[0] === "d1" && seg[1] === "database") {
      const id = seg[2];
      if (id === undefined && method === "GET") {
        rec("read");
        const name = query.get("name");
        const list = state.d1.filter(
          (d) => name === null || d.name.includes(name),
        );
        return {
          result: list.map((d) => ({
            uuid: d.uuid,
            name: d.name,
            created_at: d.created,
            version: "production",
          })),
          info: page(list.length),
        };
      }
      if (id === undefined && method === "POST") {
        rec("create");
        const { name } = json<{ name: string }>();
        if (state.d1.some((d) => d.name === name))
          throw new ApiError(
            400,
            7502,
            `A database with that name already exists`,
          );
        const d = {
          uuid: randomUUID(),
          name,
          created: new Date().toISOString(),
        };
        state.d1.push(d);
        save();
        return {
          result: {
            uuid: d.uuid,
            name,
            created_at: d.created,
            version: "production",
          },
        };
      }
      const d = state.d1.find((x) => x.uuid === id);
      if (d === undefined)
        throw notFound(7404, `The database ${id ?? ""} could not be found`);
      if (seg[3] === undefined && method === "GET") {
        rec("read");
        return {
          result: {
            uuid: d.uuid,
            name: d.name,
            created_at: d.created,
            version: "production",
            num_tables: 0,
            file_size: 0,
            read_replication: { mode: d.replication ?? "disabled" },
          },
        };
      }
      if (seg[3] === undefined && method === "PATCH") {
        rec("write");
        const b = json<{ read_replication?: { mode: string } }>();
        if (b.read_replication !== undefined)
          d.replication = b.read_replication.mode;
        save();
        return {
          result: {
            uuid: d.uuid,
            name: d.name,
            read_replication: { mode: d.replication ?? "disabled" },
          },
        };
      }
      if (seg[3] === undefined && method === "DELETE") {
        rec("delete");
        dbs.get(d.uuid)?.close();
        dbs.delete(d.uuid);
        state.d1 = state.d1.filter((x) => x !== d);
        save();
        return { result: null };
      }
      if (seg[3] === "query" && method === "POST") {
        const { sql, params = [] } = json<{
          sql: string;
          params?: SQLInputValue[];
        }>();
        rec(/^\s*(SELECT|PRAGMA)\b/i.test(sql) ? "read" : "write");
        return { result: runSql(database(d.uuid), sql, params) };
      }
    }

    // R2
    if (seg[0] === "r2" && seg[1] === "buckets") {
      if (state.r2Disabled === true) {
        rec("read");
        throw new ApiError(
          403,
          10042,
          "Please enable R2 through the Cloudflare Dashboard.",
        );
      }
      const name = seg[2];
      if (name === undefined && method === "GET") {
        rec("read");
        return {
          result: {
            buckets: Object.entries(state.r2).map(([n, b]) => ({
              name: n,
              creation_date: b.created,
              location: "ENAM",
            })),
          },
        };
      }
      if (name === undefined && method === "POST") {
        rec("create");
        const { name: n } = json<{ name: string }>();
        if (n in state.r2)
          throw new ApiError(
            409,
            10004,
            "The bucket you tried to create already exists.",
          );
        state.r2[n] = {
          created: new Date().toISOString(),
          lifecycle: [structuredClone(DEFAULT_ABORT_RULE)],
        };
        save();
        return {
          result: {
            name: n,
            creation_date: state.r2[n].created,
            location: "ENAM",
          },
        };
      }
      const b = name === undefined ? undefined : state.r2[name];
      if (name === undefined || b === undefined)
        throw notFound(10006, "The specified bucket does not exist.");
      if (seg[3] === undefined && method === "GET") {
        rec("read");
        return {
          result: {
            name,
            creation_date: b.created,
            location: "ENAM",
            storage_class: "Standard",
          },
        };
      }
      if (seg[3] === "lifecycle" && method === "GET") {
        rec("read");
        return { result: { rules: b.lifecycle } };
      }
      if (seg[3] === "lifecycle" && method === "PUT") {
        rec("write");
        b.lifecycle = json<{ rules: LifecycleRule[] }>().rules;
        save();
        return { result: {} };
      }
      if (seg[3] === "objects" && seg.length > 4) {
        const key = seg.slice(4).join("/");
        b.objects ??= {};
        if (method === "GET") {
          rec("read");
          const v = b.objects[key];
          if (v === undefined)
            throw notFound(10007, "The specified key does not exist.");
          return { result: undefined, raw: v };
        }
        if (method === "PUT") {
          rec("write");
          b.objects[key] = body;
          save();
          return { result: { key, size: body.length } };
        }
      }
    }

    // Queues
    if (seg[0] === "queues") {
      const id = seg[1];
      if (id === undefined && method === "GET") {
        rec("read");
        return {
          result: state.queues.map((q) => ({
            queue_id: queueId(q),
            queue_name: q,
            created_on: "2026-01-01T00:00:00Z",
          })),
          info: page(state.queues.length),
        };
      }
      if (id === undefined && method === "POST") {
        rec("create");
        const { queue_name } = json<{ queue_name: string }>();
        if (state.queues.includes(queue_name))
          throw new ApiError(
            409,
            11009,
            "A queue with this name already exists",
          );
        state.queues.push(queue_name);
        save();
        return {
          result: { queue_id: queueId(queue_name), queue_name },
        };
      }
      const q = state.queues.find((x) => queueId(x) === id);
      if (q === undefined) throw notFound(11000, "Queue does not exist.");
      if (method === "DELETE") {
        rec("delete");
        state.queues = state.queues.filter((x) => x !== q);
        save();
        return { result: null };
      }
    }

    // Workers' secrets
    if (
      seg[0] === "workers" &&
      seg[1] === "scripts" &&
      seg[3] === "secrets" &&
      method === "GET"
    ) {
      rec("read");
      const w = state.workers[seg[2] ?? ""];
      if (w === undefined)
        throw notFound(10007, "This Worker does not exist on your account.");
      return {
        result: w.secrets.map((name) => ({ name, type: "secret_text" })),
      };
    }

    // Account API tokens
    if (seg[0] === "tokens") {
      state.tokens ??= [];
      const id = seg[1];
      if (id === undefined && method === "GET") {
        rec("read");
        const list = state.tokens.map((t) => ({
          id: t.id,
          name: t.name,
          status: "active",
          policies: t.policies,
        }));
        return { result: list, info: page(list.length) };
      }
      if (id === undefined && method === "POST") {
        rec("create");
        const { name, policies } = json<{ name: string; policies: unknown }>();
        const t = {
          id: randomBytes(16).toString("hex"),
          name,
          value: randomBytes(30).toString("base64url"),
          policies,
        };
        state.tokens.push(t);
        save();
        return { result: { ...t, status: "active" } };
      }
      if (id !== undefined && method === "DELETE") {
        rec("delete");
        if (!state.tokens.some((t) => t.id === id))
          throw notFound(1003, "Token not found");
        state.tokens = state.tokens.filter((t) => t.id !== id);
        save();
        return { result: { id } };
      }
    }

    // The account's container registry
    if (
      seg[0] === "containers" &&
      seg[1] === "registries" &&
      seg[3] === "credentials" &&
      method === "POST"
    ) {
      rec("read");
      return {
        result: {
          account_id: state.account.id,
          registry_host: seg[2],
          username: "v1",
          password: "dry-run-registry-password",
        },
      };
    }
    throw new ApiError(
      400,
      10000,
      `the dry run's API stand-in has no ${method} ${p}`,
    );
  };

  const server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://stand-in");
      const path = url.pathname.replace(/^\/client\/v4/, "");
      res.setHeader("content-type", "application/json");
      try {
        const r = handle(req.method ?? "GET", path, url.searchParams, body);
        if (r.raw !== undefined) {
          res.end(r.raw);
          return;
        }
        res.end(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: r.result,
            ...(r.info !== undefined ? { result_info: r.info } : {}),
          }),
        );
      } catch (e) {
        const err =
          e instanceof ApiError
            ? e
            : new ApiError(500, 10000, (e as Error).message);
        res.statusCode = err.status;
        res.end(
          JSON.stringify({
            success: false,
            errors: [{ code: err.code, message: err.message }],
            messages: [],
            result: null,
          }),
        );
      }
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/client/v4`,
    state,
    log,
    save,
    close: async () => {
      for (const db of dbs.values()) db.close();
      dbs.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** One page holding everything: the stand-in never pages. */
const page = (count: number) => ({
  page: 1,
  per_page: Math.max(count, 20),
  count,
  total_count: count,
});

/**
 * D1's /query on a SQLite file: one result per statement. A single statement answers its rows;
 * several (a migration file and its bookkeeping insert) run together and answer none, as each
 * of them does.
 */
function runSql(
  db: DatabaseSync,
  sql: string,
  params: SQLInputValue[],
): { results: unknown[]; success: true; meta: object }[] {
  const meta = { changed_db: false, changes: 0, rows_read: 0, rows_written: 0 };
  const statements = sql
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
  try {
    if (statements.length <= 1) {
      const st = db.prepare(sql);
      const rows = st.columns().length > 0 ? st.all(...params) : [];
      if (st.columns().length === 0) st.run(...params);
      return [{ results: rows, success: true, meta }];
    }
    db.exec(sql);
    return statements.map(() => ({ results: [], success: true, meta }));
  } catch (e) {
    throw new ApiError(400, 7500, `${(e as Error).message}: SQLITE_ERROR`);
  }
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
