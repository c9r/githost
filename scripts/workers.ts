// The Workers of `pnpm acceptance:serve`: the gateway's and the web UI's Build Output
// (`cf build --mode local` and `astro build`, .cloudflare/output/v1/) run in one
// Miniflare, in serve's own process.
//
// Why Miniflare directly, not `cf dev` or `vite preview` (program projects/selfhost/notebooks/deps.md,
// "Where this points for serve"): serve runs one prebuilt build with no network after install, and
// every request should reach workerd with no Node hop. `vite preview` puts Vite's Node server and
// dispatchFetch in front of every request and fetches workers.cloudflare.com at start; `cf dev` and
// `wrangler dev` add a proxy Worker, an inspector and watchers. Miniflare is the layer all of them
// build on, documented for advanced use (developers.cloudflare.com/workers/testing/miniflare/), and
// v5 takes the same configuration shape as cloudflare.config.ts. Since v5, Miniflare discovers no
// modules itself: the Build Output's manifest, as @cloudflare/build-output-utils resolves it, is
// the module graph.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import {
  type BuildOutputWorker,
  readBuildOutput,
} from "@cloudflare/build-output-utils";
import {
  fetch as miniflareFetch,
  Log,
  LogLevel,
  Miniflare,
  type Request as MiniflareRequest,
  type Response as MiniflareResponse,
  type WorkerOptions,
} from "miniflare";

/** A Worker's module, as Miniflare takes it. */
type Module = NonNullable<
  WorkerOptions["config"]["manifest"]
>["modules"][string];

/** Module types whose contents Miniflare takes as text; the rest as bytes. */
const TEXT = new Set([
  "esm",
  "cjs",
  "text",
  "json",
  "python",
  "python-requirement",
  "sourcemap",
]);

/** A binding from the Build Output, as Miniflare takes it. The two packages' types differ only for
 * Hyperdrive (Miniflare requires its `dev` settings), which githost doesn't use. */
type Binding = NonNullable<BuildOutputWorker["config"]["env"]>[string];
function binding(name: string, b: Binding) {
  if (b.type === "hyperdrive")
    throw new Error(
      `${name}: a Hyperdrive binding, which serve doesn't support`,
    );
  return b;
}

/** An export from the Build Output, as Miniflare takes it. They differ only for a Durable Object
 * with a Container, which a local build doesn't declare: serve runs the engine and the runner as
 * native processes instead (scripts/serve-system.ts). */
type Export = NonNullable<BuildOutputWorker["config"]["exports"]>[string];
/** The exports a Container can attach to: SQLite-backed Durable Objects. */
type SqliteExport = Extract<Export, { storage: "sqlite" }>;
const isSqlite = (e: Export): e is SqliteExport =>
  "storage" in e && e.storage === "sqlite";
function exported(name: string, e: Export) {
  if (!isSqlite(e)) return e;
  if (e.container !== undefined)
    throw new Error(
      `${name}: a Container, which a local build doesn't declare (build with --mode local)`,
    );
  return { ...e, container: undefined };
}

/** One Worker's Build Output as Miniflare's options, with `text` set as text bindings over its env. */
export function workerOptions(
  w: BuildOutputWorker,
  text: Record<string, string>,
  outbound?: Outbound,
): WorkerOptions {
  const { manifest, assets, env, exports, ...config } = w.config;
  if (manifest === undefined || w.bundleDir === undefined)
    throw new Error(`${w.configPath}: a Worker with no bundle`);
  const bundle = w.bundleDir;
  const modules: Record<string, Module> = {};
  for (const [name, m] of Object.entries(manifest.modules)) {
    const bytes = readFileSync(join(bundle, name));
    modules[name] = TEXT.has(m.type)
      ? { type: m.type, contents: bytes.toString("utf8") }
      : { type: m.type, contents: new Uint8Array(bytes) };
  }
  return {
    config: {
      ...config,
      env: {
        ...Object.fromEntries(
          Object.entries(env ?? {}).map(([k, b]) => [k, binding(k, b)]),
        ),
        ...Object.fromEntries(
          Object.entries(text).map(([k, value]) => [
            k,
            { type: "text", value },
          ]),
        ),
      },
      ...(exports !== undefined
        ? {
            exports: Object.fromEntries(
              Object.entries(exports).map(([k, e]) => [k, exported(k, e)]),
            ),
          }
        : {}),
      manifest: { mainModule: manifest.mainModule, modules },
      ...(w.assetsDir !== undefined
        ? {
            assets: {
              ...assets,
              directory: w.assetsDir,
              hasUserWorker: true,
            },
          }
        : {}),
    },
    ...(outbound !== undefined
      ? { dev: { outboundService: { type: "fetcher", handler: outbound } } }
      : {}),
  };
}

/**
 * `o` taking `routes` on Miniflare's entry: Miniflare matches its Workers' fetch triggers there, as
 * Cloudflare matches routes on a zone, and sends what none takes to the first Worker.
 */
function withRoutes(
  o: WorkerOptions,
  routes: readonly string[],
): WorkerOptions {
  if (routes.length === 0) return o;
  return {
    ...o,
    config: {
      ...o.config,
      triggers: [
        ...(o.config.triggers ?? []),
        ...routes.map((pattern) => ({ type: "fetch" as const, pattern })),
      ],
    },
  };
}

/** Where a Worker's own fetches go, in place of the network (a test run's routing; serve-system.ts). */
export type Outbound = (
  request: MiniflareRequest,
) => Promise<MiniflareResponse>;

/**
 * A test run's own servers on loopback, reached by a public name, only when the run asks for them
 * (GITHOST_TEST_RECEIVERS=1): a fetch to `r<port>.receiver.test` goes to 127.0.0.1:<port>, and every
 * other fetch goes out as asked. Webhook receivers (tests/api/hookserver.ts) and a connected app's
 * metadata document (tests/system/connected-chat.test.ts) are fetched this way: the Worker sees a
 * public https name, so its address checks stay on and no setting turns them off. `.test` is
 * reserved (RFC 2606): nothing real answers there. Otherwise undefined: the network, as in production.
 */
export function testReceivers(): Outbound | undefined {
  if (process.env.GITHOST_TEST_RECEIVERS !== "1") return undefined;
  return async (request) => {
    const url = new URL(request.url);
    const m = /^r(\d{1,5})\.receiver\.test$/.exec(url.hostname);
    if (m?.[1] === undefined) return miniflareFetch(request);
    url.protocol = "http:";
    url.hostname = "127.0.0.1";
    url.port = m[1];
    // The request as sent; redirects not followed, as both callers ask.
    return miniflareFetch(url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: "manual",
      ...(request.body === null ? {} : { duplex: "half" }),
    });
  };
}

export interface Project {
  /** The app's directory: its Build Output is <dir>/.cloudflare/output/v1. */
  dir: string;
  /** Values for text bindings, set over the Build Output's own (serve's vars and local secrets). */
  text: Record<string, string>;
  /** Miniflare's local-only settings for it: a direct socket to a named entrypoint, say. */
  dev?: WorkerOptions["dev"] | undefined;
  /** The paths it takes on Miniflare's one entry (Miniflare's route patterns); the first takes the rest. */
  routes?: readonly string[] | undefined;
  /** The Worker's fetches, routed here before the network. Absent: the network, as in production. */
  outbound?: Outbound | undefined;
}

/**
 * Start `workers` in one Miniflare on 127.0.0.1:`port`, the first one receiving requests, with
 * Durable Objects, D1, R2 and the rest persisted under `persist`. A Project is read from its Build
 * Output; any other Worker is given as Miniflare takes it (a test's mock of another Worker).
 */
export async function startWorkers({
  workers,
  port,
  persist,
  onLog,
  count = false,
}: {
  workers: readonly (Project | WorkerOptions)[];
  port: number;
  persist: string;
  onLog: (line: string) => void;
  /**
   * Record every invocation and every subrequest it makes: workerd's own trace, each call a span
   * under the invocation that made it, kept by Miniflare's collector and read back by SQL at
   * COUNT_QUERY on the serve's port (tests/system/subrequests.ts holds each to its route's bound).
   * Each Durable Object invocation's rows read and written go into the same trace, as a `rows`
   * span (packages/lib/src/row-meter.ts; tests/system/rows.ts reads them).
   * For tests: the query answers anyone who reaches the port.
   */
  count?: boolean | undefined;
}): Promise<Miniflare> {
  const options = await Promise.all(
    workers.map(async (w) =>
      "dir" in w
        ? withRoutes(
            {
              ...workerOptions(
                (await readBuildOutput(w.dir)).workers.default,
                // A counting serve meters its Durable Objects' rows too (lib/row-meter.ts).
                count ? { ...w.text, GITHOST_ROW_METER: "1" } : w.text,
                w.outbound,
              ),
              ...(w.dev !== undefined ? { dev: w.dev } : {}),
            },
            w.routes ?? [],
          )
        : w,
    ),
  );
  const mf = new Miniflare({
    host: "127.0.0.1",
    port,
    workers: options,
    resourcePersistencePath: persist,
    // Nothing in another process to find, and no registry folder to watch.
    enableDevRegistry: false,
    // No fetch of the request.cf object from workers.cloudflare.com: no network after install.
    cf: false,
    // Nothing reads Miniflare's per-request lines; the Workers' own console output still comes through.
    logRequests: false,
    log: new LineLog(onLog),
    ...(count ? { unsafeObservability: true, unsafeLocalExplorer: true } : {}),
  });
  await mf.ready;
  return mf;
}

/** Where a counting serve answers SQL over its trace (Miniflare's local explorer): POST {sql, params}. */
export const COUNT_QUERY =
  "/cdn-cgi/local/explorer/api/local/observability/query";

/** Miniflare's log, one line at a time to `onLog`. */
class LineLog extends Log {
  readonly #onLog: (line: string) => void;
  constructor(onLog: (line: string) => void) {
    super(LogLevel.INFO);
    this.#onLog = onLog;
  }
  override log(message: string): void {
    for (const l of message.split("\n")) this.#onLog(l);
  }
}

/**
 * gh's local hosts (scripts/gh-local.ts) as a Worker of a serve's own, never deployed: Miniflare
 * routes github.localhost and api.github.localhost to it, and it rewrites their paths to the ones
 * production serves. `GATEWAY` names the Worker that takes the rest; `API`, where given, the one
 * that takes /api/* (the split system's api, which Miniflare's routes reach only from its entry,
 * not from a service binding). `AUTH`, where given, takes auth's apex paths (`patterns`, its
 * PUBLIC_PATTERNS: gh's device flow at /login/device/code and /login/oauth/access_token), for the
 * same reason. Give it after the Worker that takes the port's other requests.
 */
export function ghLocalWorker(services: {
  GATEWAY: string;
  API: string | undefined;
  AUTH?: { worker: string; patterns: readonly string[] } | undefined;
}): WorkerOptions {
  const source = readFileSync(join(import.meta.dirname, "gh-local.ts"), "utf8");
  return {
    config: {
      name: "githost-gh-local",
      compatibilityDate: "2026-12-01",
      triggers: [
        { type: "fetch", pattern: "github.localhost/*" },
        { type: "fetch", pattern: "api.github.localhost/*" },
      ],
      env: {
        GATEWAY: { type: "worker", worker: services.GATEWAY },
        ...(services.API === undefined
          ? {}
          : { API: { type: "worker" as const, worker: services.API } }),
        ...(services.AUTH === undefined
          ? {}
          : {
              AUTH: { type: "worker" as const, worker: services.AUTH.worker },
              AUTH_PATTERNS: {
                type: "text" as const,
                value: JSON.stringify(services.AUTH.patterns),
              },
            }),
      },
      manifest: {
        mainModule: "gh-local.js",
        modules: {
          "gh-local.js": {
            type: "esm",
            contents: stripTypeScriptTypes(source),
          },
        },
      },
    },
  };
}
