// Rate limits (docs/api/rate-limits.md, "Rate limits"): GitHub's primary limits per account (and per token
// beside it), the secondary limit on content-creating writes, and a job token's limit. Counted
// in the SQLite of the Durable Object the request already calls to authenticate: the caller's
// Account DO (verify()), or for a job token the Repo DO (policy()). No call of its own.
//
// - Primary: a fixed window per bucket that starts at the first charged request in it and lasts
//   an hour (GitHub's); `reset` is its end in epoch seconds. Buckets: "core" (REST, 1 a request)
//   and "graphql" (points: the planner's cost). The numbers reported are the account's, which all
//   its tokens and sessions share, as on GitHub; each token's own use is kept beside them.
// - Secondary: a sliding window over the account's content-creating writes, at most 80 a minute
//   and 500 an hour. Refused writes aren't recorded, so the table holds at most an hour's limit of rows (500,
//   or what a site administrator set).
// - A request over a limit is refused and not counted.
//
// RATE_LIMITS (a JSON var) overrides the defaults for tests only (tests/api/limits.ts starts its
// own serve with GITHOST_RATE_LIMITS); production config never sets it (docs/selfhost/deploy.md).
import type { SqlStorage } from "@cloudflare/workers-types";

/** "web": page views of the web UI (index.ts UiApi), charged once a page, never shown in the API's headers. */
export type Resource = "core" | "graphql" | "web";

/** What a request costs, set by the router before it authenticates (auth/meter.ts). */
export interface Meter {
  resource: Resource;
  /** 0 for conditional requests (charged later if they answer 200) and GET /rate_limit. */
  cost: number;
  /** Content-creating: counts toward the secondary limit. */
  write: boolean;
  /** If-None-Match or If-Modified-Since was sent. */
  conditional: boolean;
}

export interface Bucket {
  limit: number;
  used: number;
  remaining: number;
  /** Epoch seconds. */
  reset: number;
}

export interface RateState {
  core: Bucket;
  graphql: Bucket;
  web: Bucket;
  /** The bucket this request was charged to. */
  resource: Resource;
  refused: "primary" | "secondary" | undefined;
  /** Seconds to wait (secondary refusals). */
  retryAfter: number;
  /** Anonymous: counted by the AnonLimiter binding, which says only yes or no (no used/remaining). */
  anonymous?: true | undefined;
}

export interface Limits {
  core: number;
  graphql: number;
  /** Secondary: content-creating writes per minute and per hour. */
  minute: number;
  hour: number;
  /** The primary window, seconds. */
  windowS: number;
  /** A job token (GITHUB_TOKEN), per job, per window. */
  job: number;
  /** Anonymous callers per IP per minute (the AnonLimiter binding's config holds the real one). */
  anon: number;
  /** Web UI page views per account per window: far past browsing, so a person never meets it; it binds scrapers. */
  web: number;
}

export const DEFAULTS: Limits = {
  core: 5000,
  graphql: 5000,
  minute: 80,
  hour: 500,
  windowS: 3600,
  job: 1000,
  anon: 60,
  web: 2000,
};

/** Caps on an account's limits (null: the defaults). Owners set core and graphql on their agents; a site administrator sets any, on anyone. */
export interface Caps {
  core?: number;
  graphql?: number;
  /** Secondary: writes a minute and an hour (site administrators only). */
  writes_per_minute?: number;
  writes_per_hour?: number;
}

const CAP_FIELDS = {
  core: "core",
  graphql: "graphql",
  writes_per_minute: "minute",
  writes_per_hour: "hour",
} as const;

const cache = new Map<string, Limits>();

/** The limits in force: DEFAULTS, or RATE_LIMITS' overrides (tests only). */
export function limitsOf(env: { RATE_LIMITS?: string }): Limits {
  // Unset and empty both mean no overrides.
  const raw = env.RATE_LIMITS === "" ? undefined : env.RATE_LIMITS;
  if (raw === undefined) return DEFAULTS;
  let l = cache.get(raw);
  if (l === undefined) {
    let o: Record<string, unknown> = {};
    try {
      o = JSON.parse(raw) as Record<string, unknown>;
    } catch {}
    l = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS) as (keyof Limits)[]) {
      const v = o[k];
      if (typeof v === "number" && Number.isInteger(v) && v > 0) l[k] = v;
    }
    cache.set(raw, l);
  }
  return l;
}

// Frozen: version 1 of the Repo and Account DOs' migrations (repo/schema.ts, accounts/account.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
export function ensureRateTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS rate (k TEXT PRIMARY KEY, reset INTEGER NOT NULL, used INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS rate_writes (at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS rate_writes_at ON rate_writes(at);
  `);
}

const sec = (ms: number) => Math.floor(ms / 1000);

/** A bucket's state at `now` (an expired or missing row is a fresh window, not yet written). */
function read(
  sql: SqlStorage,
  k: string,
  limit: number,
  now: number,
  windowS: number,
): Bucket {
  const r = sql
    .exec<{ reset: number; used: number }>(
      "SELECT reset, used FROM rate WHERE k = ?",
      k,
    )
    .toArray()[0];
  const live = r !== undefined && r.reset > sec(now);
  const used = live ? r.used : 0;
  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
    reset: live ? r.reset : sec(now) + windowS,
  };
}

function add(sql: SqlStorage, k: string, b: Bucket, cost: number): Bucket {
  sql.exec(
    "INSERT INTO rate (k, reset, used) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET reset = excluded.reset, used = excluded.used",
    k,
    b.reset,
    b.used + cost,
  );
  return {
    ...b,
    used: b.used + cost,
    remaining: Math.max(0, b.limit - b.used - cost),
  };
}

/**
 * Charge `meter` to the buckets under `prefix` (an account: ""; a job: "job:<key>:"), and to the
 * token's beside them. Returns the state to report; refused requests change nothing.
 */
export function charge(
  sql: SqlStorage,
  o: {
    limits: Limits;
    caps: Caps | null;
    tokenId: string | null;
    meter: Meter;
    now?: number;
    prefix?: string;
    secondary?: boolean;
    jobLimit?: number;
  },
): RateState {
  const now = o.now ?? Date.now();
  const { limits, meter } = o;
  const prefix = o.prefix ?? "";
  const limitOf = (r: Resource) =>
    o.jobLimit ??
    Math.min(
      (r === "web" ? undefined : o.caps?.[r]) ?? limits[r],
      Number.MAX_SAFE_INTEGER,
    );
  const state: RateState = {
    core: read(sql, `${prefix}core`, limitOf("core"), now, limits.windowS),
    graphql: read(
      sql,
      `${prefix}graphql`,
      limitOf("graphql"),
      now,
      limits.windowS,
    ),
    web: read(sql, `${prefix}web`, limitOf("web"), now, limits.windowS),
    resource: meter.resource,
    refused: undefined,
    retryAfter: 0,
  };
  const b = state[meter.resource];
  // A conditional request (free unless it answers 200) is still refused once nothing remains;
  // GET /rate_limit (free, not conditional) never is.
  if (meter.conditional ? b.remaining <= 0 : b.used + meter.cost > b.limit) {
    state.refused = "primary";
    state.retryAfter = Math.max(1, b.reset - sec(now));
    return state;
  }
  const secondary = (o.secondary ?? true) && meter.write;
  if (secondary) {
    sql.exec("DELETE FROM rate_writes WHERE at <= ?", now - 3_600_000);
    const minute = sql
      .exec<{ n: number; first: number | null }>(
        "SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_writes WHERE at > ?",
        now - 60_000,
      )
      .one();
    const hour = sql
      .exec<{ n: number; first: number | null }>(
        "SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_writes",
      )
      .one();
    const perMinute = o.caps?.writes_per_minute ?? limits.minute;
    const perHour = o.caps?.writes_per_hour ?? limits.hour;
    const over =
      minute.n >= perMinute
        ? (minute.first ?? now) + 60_000
        : hour.n >= perHour
          ? (hour.first ?? now) + 3_600_000
          : null;
    if (over !== null) {
      state.refused = "secondary";
      state.retryAfter = Math.max(1, Math.ceil((over - now) / 1000));
      return state;
    }
    sql.exec("INSERT INTO rate_writes (at) VALUES (?)", now);
  }
  if (meter.cost > 0) {
    state[meter.resource] = add(
      sql,
      `${prefix}${meter.resource}`,
      b,
      meter.cost,
    );
    if (o.tokenId !== null) {
      const k = `${prefix}${meter.resource}:t:${o.tokenId}`;
      add(sql, k, read(sql, k, b.limit, now, limits.windowS), meter.cost);
    }
  }
  return state;
}

/** A charge after the answer (a conditional request that answered 200): never refused. */
export function chargeLate(
  sql: SqlStorage,
  o: {
    limits: Limits;
    caps: Caps | null;
    tokenId: string | null;
    resource: Resource;
    cost: number;
    prefix?: string;
    jobLimit?: number;
  },
): void {
  const now = Date.now();
  const prefix = o.prefix ?? "";
  const limit =
    o.jobLimit ??
    (o.resource === "web" ? undefined : o.caps?.[o.resource]) ??
    o.limits[o.resource];
  add(
    sql,
    `${prefix}${o.resource}`,
    read(sql, `${prefix}${o.resource}`, limit, now, o.limits.windowS),
    o.cost,
  );
  if (o.tokenId !== null) {
    const k = `${prefix}${o.resource}:t:${o.tokenId}`;
    add(sql, k, read(sql, k, limit, now, o.limits.windowS), o.cost);
  }
}

/** The state without charging anything (GET /rate_limit's own numbers come from verify; this is for tests and the UI). */
export function peek(
  sql: SqlStorage,
  limits: Limits,
  caps: Caps | null,
  now = Date.now(),
): Pick<RateState, "core" | "graphql"> {
  return {
    core: read(sql, "core", caps?.core ?? limits.core, now, limits.windowS),
    graphql: read(
      sql,
      "graphql",
      caps?.graphql ?? limits.graphql,
      now,
      limits.windowS,
    ),
  };
}

/** What an exempt caller (the administrator token) sees: the defaults, never decreasing. */
export function exempt(
  limits: Limits,
  resource: Resource,
  now = Date.now(),
): RateState {
  const full = (limit: number): Bucket => ({
    limit,
    used: 0,
    remaining: limit,
    reset: sec(now) + limits.windowS,
  });
  return {
    core: full(limits.core),
    graphql: full(limits.graphql),
    web: full(limits.web),
    resource,
    refused: undefined,
    retryAfter: 0,
  };
}

/** An anonymous caller, from the AnonLimiter binding's answer (`ok`): per IP, per minute. */
export function anonymous(
  limits: Limits,
  resource: Resource,
  ok: boolean,
  now = Date.now(),
): RateState {
  const reset = sec(now) - (sec(now) % 60) + 60;
  const b = (limit: number): Bucket => ({
    limit,
    used: ok ? 0 : limit,
    remaining: ok ? limit : 0,
    reset,
  });
  return {
    core: b(limits.anon),
    graphql: b(0),
    web: b(0),
    resource,
    refused: ok ? undefined : "primary",
    retryAfter: Math.max(1, reset - sec(now)),
    anonymous: true,
  };
}

/**
 * Validate caps: positive integers, at most the defaults unless `admin` (a site administrator),
 * who alone may also set the secondary limit's.
 */
export function validCaps(
  v: unknown,
  limits: Limits,
  admin: boolean,
): Caps | null | string {
  if (v === null) return null;
  if (typeof v !== "object" || Array.isArray(v))
    return "rate_limit must be an object {core, graphql} or null";
  const out: Caps = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const field = Object.hasOwn(CAP_FIELDS, k)
      ? CAP_FIELDS[k as keyof typeof CAP_FIELDS]
      : undefined;
    if (
      field === undefined ||
      (!admin && field !== "core" && field !== "graphql")
    )
      return `rate_limit has no field ${k}; use ${admin ? Object.keys(CAP_FIELDS).join(", ") : "core and graphql"}`;
    if (x === null || x === undefined) continue;
    if (typeof x !== "number" || !Number.isInteger(x) || x < 1)
      return `rate_limit.${k} must be a positive integer`;
    if (x > limits[field] && !admin)
      return `rate_limit.${k} can't exceed ${limits[field]} (the default); only a site administrator may raise it`;
    out[k as keyof Caps] = x;
  }
  return Object.keys(out).length > 0 ? out : null;
}
