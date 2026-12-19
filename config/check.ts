// The Workers' check (`pnpm check:workers`): builds every Worker's cloudflare.config.ts as cf does,
// locally and as an instance deploys it, and holds what they produced to config/workers.ts:
// - each Worker binds exactly the Workers and classes its entry says, and nothing that isn't one;
// - the call graph has no cycle but through engine → api, the one edge against its order, so a deploy
//   from the leaves never names a missing Worker but that one (config/workers.ts Edge.against);
// - every Durable Object class has exactly one defining Worker;
// - every queue has exactly one consumer, and only the Workers QUEUES names send to it;
// - every Worker's fetch goes out as the internet's does (global_fetch_strictly_public);
// - the hooks Worker binds the Worker Loader exactly when the instance has hooks on;
// - the Workers that answer which upload they run bind its metadata, and only they.
//
// Node, not the Workers pool: it runs `cf build`.
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import * as Api from "../apps/api/src/routes.ts";
import * as Auth from "../apps/auth/src/routes.ts";
import * as Engine from "../apps/engine/src/routes.ts";
import * as Git from "../apps/git/src/routes.ts";
import * as Mcp from "../apps/mcp/src/routes.ts";
import * as Repo from "../apps/repo/src/routes.ts";
import * as Web from "../apps/web/src/routes.ts";
import { hiddenRoutes } from "../packages/lib/src/route-table.ts";
import { readInstance, type Instance } from "../scripts/selfhost/instance.ts";
import { RESOURCES } from "./all-resources.ts";
import { mcpOriginOf, OWN_HOSTS, ownHostsOf } from "./worker-config.ts";
import { cfBuild } from "./cf-build.ts";
import {
  directoryImportProblems,
  readCastProblems,
  sourceFiles,
  type SourceFile,
} from "./directory-writers.ts";
import { configReach, configReachProblems } from "./config-reach.ts";
import { ISSUERS, keyFor, makeKeys } from "./keys.ts";
import {
  LOCAL_ORIGIN,
  secretProblems,
  subrequestLimit,
  type WorkerInstance,
  type WorkerResources,
} from "./resources.ts";
import {
  PENDING,
  QUEUES,
  WEB_ONLY,
  patternMatches,
  WORKERS,
  edgesIn,
  serviceBinding,
  COMMIT_VAR,
  VERSION_BINDING,
  type Mode,
  type Role,
  type WorkerSpec,
} from "./workers.ts";

const ROOT = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "githost-workers-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

interface Binding {
  readonly type: string;
  readonly worker?: string;
  readonly exportName?: string;
  readonly name?: string;
  /** A text binding's value. */
  readonly value?: string;
}

interface Built {
  readonly name: string;
  readonly env: Readonly<Record<string, Binding>>;
  readonly exports: Readonly<Record<string, { readonly type: string }>>;
  readonly compatibilityFlags: readonly string[];
  readonly limits: { readonly subrequests?: number; readonly cpuMs?: number };
  readonly triggers: readonly {
    readonly type: string;
    readonly name?: string;
    readonly pattern?: string;
    readonly schedule?: string;
  }[];
}

/** A build's worker.config.json, where cf leaves out what a Worker doesn't have. */
interface RawBuilt {
  readonly name: string;
  readonly env: Readonly<Record<string, Binding>>;
  readonly exports?: Built["exports"] | undefined;
  readonly compatibilityFlags?: Built["compatibilityFlags"] | undefined;
  readonly limits?: Built["limits"] | undefined;
  readonly triggers?: Built["triggers"] | undefined;
}

function isBuilt(v: unknown): v is RawBuilt {
  return (
    typeof v === "object" &&
    v !== null &&
    "name" in v &&
    typeof v.name === "string" &&
    "env" in v &&
    typeof v.env === "object"
  );
}

/** The commit an instance's build is given, as a deploy gives it (scripts/selfhost/cf.ts deployArgs). */
const TEST_COMMIT = "0123456789ab";

/** Builds `spec`'s package in `mode` (with GITHOST_INSTANCE when given) and reads its config. */
function build(spec: WorkerSpec, mode: Mode, instance?: string): Built {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (instance !== undefined) {
    env.GITHOST_INSTANCE = instance;
    env[COMMIT_VAR] = TEST_COMMIT;
  } else {
    delete env.GITHOST_INSTANCE;
    delete env[COMMIT_VAR];
  }
  const dir = join(ROOT, spec.dir);
  cfBuild(spec.role, dir, mode, env);
  const parsed: unknown = JSON.parse(
    readFileSync(
      join(dir, ".cloudflare/output/v1/workers/default/worker.config.json"),
      "utf8",
    ),
  );
  ok(isBuilt(parsed), `${spec.role}: no Worker config in the build output`);
  return {
    name: parsed.name,
    env: parsed.env,
    exports: parsed.exports ?? {},
    compatibilityFlags: parsed.compatibilityFlags ?? [],
    limits: parsed.limits ?? {},
    triggers: parsed.triggers ?? [],
  };
}

/** An instance as selfhost renders one: names prefixed, images pinned (so no Docker). */
function instanceFile(): string {
  const workers: Partial<Record<Role, WorkerInstance>> = {};
  for (const w of WORKERS) {
    const r: WorkerResources = RESOURCES[w.role]("production");
    workers[w.role] = {
      name: `t1-${w.role}`,
      resources: {
        ...r,
        // Chosen per instance by selfhost; any ids do here.
        ratelimits: r.ratelimits.map((l) => ({
          ...l,
          namespaceId:
            l.binding === "AnonLimiter"
              ? "9001"
              : l.binding === "GitLimiter"
                ? "9003"
                : l.binding === "GitStartLimiter"
                  ? "9004"
                  : "9002",
        })),
        containers: r.containers.map((c) => ({
          ...c,
          name: `t1-${c.name}`,
          image: `registry.cloudflare.com/t1/${c.key}@sha256:${"0".repeat(64)}`,
        })),
      },
      vars: {},
      ...(w.role === "web" ? { host: "git.example.com" } : {}),
      ...(w.role === "mcp" ? { host: "mcp.example.com" } : {}),
    };
  }
  const instance: Instance = {
    host: "git.example.com",
    workers,
  };
  const path = join(scratch, "instance.json");
  writeFileSync(path, JSON.stringify(instance));
  return path;
}

interface Case {
  readonly label: string;
  readonly mode: Mode;
  readonly instance: string | undefined;
  readonly prefix: string;
}

const CASES: readonly Case[] = [
  {
    label: "local",
    mode: "local",
    instance: undefined,
    prefix: "githost",
  },
  {
    label: "an instance",
    mode: "production",
    instance: instanceFile(),
    prefix: "t1",
  },
];

/** The Workers a built config calls, with the classes of each it binds. */
function edgesOf(
  self: string,
  b: Built,
  roleOf: ReadonlyMap<string, Role>,
): Map<Role, Set<string>> {
  const out = new Map<Role, Set<string>>();
  for (const [binding, v] of Object.entries(b.env)) {
    if (v.type !== "worker" && v.type !== "durable-object") continue;
    if (v.worker === undefined || v.worker === self) continue;
    const to = roleOf.get(v.worker);
    ok(
      to !== undefined,
      `${self}: ${binding} binds ${v.worker}, which isn't a githost Worker`,
    );
    const classes = out.get(to) ?? new Set<string>();
    if (v.type === "durable-object" && v.exportName !== undefined)
      classes.add(v.exportName);
    out.set(to, classes);
  }
  return out;
}

/** A cycle in `graph`, as the roles along it, or undefined. */
function cycleIn(
  graph: ReadonlyMap<Role, ReadonlySet<Role>>,
): Role[] | undefined {
  const state = new Map<Role, "open" | "done">();
  const path: Role[] = [];
  const visit = (r: Role): Role[] | undefined => {
    if (state.get(r) === "done") return undefined;
    if (state.get(r) === "open") return [...path.slice(path.indexOf(r)), r];
    state.set(r, "open");
    path.push(r);
    for (const to of graph.get(r) ?? []) {
      const c = visit(to);
      if (c !== undefined) return c;
    }
    path.pop();
    state.set(r, "done");
    return undefined;
  };
  for (const r of graph.keys()) {
    const c = visit(r);
    if (c !== undefined) return c;
  }
  return undefined;
}

for (const c of CASES) {
  void describe(`the Workers, ${c.label}`, () => {
    const specs = WORKERS.filter((w) => !PENDING.has(w.role));
    const roleOf = new Map<string, Role>(
      WORKERS.map((w) => [`${c.prefix}-${w.role}`, w.role]),
    );
    const built = new Map<Role, Built>();
    const get = (spec: WorkerSpec): Built => {
      const have = built.get(spec.role);
      if (have !== undefined) return have;
      const b = build(spec, c.mode, c.instance);
      built.set(spec.role, b);
      return b;
    };

    void it("api, auth and mcp name one resource: the instance's own host, from one setting", () => {
      const origins = specs
        .filter((s) => ["api", "auth", "mcp"].includes(s.role))
        .map((s) => get(s).env.MCP_ORIGIN?.value);
      deepStrictEqual(
        origins,
        c.mode === "production"
          ? Array(3).fill("https://git.example.com")
          : Array(3).fill(LOCAL_ORIGIN),
      );
    });

    for (const spec of specs)
      void it(`${spec.role} binds what config/workers.ts says, and defines its classes`, () => {
        const b = get(spec);
        const self = `${c.prefix}-${spec.role}`;
        strictEqual(b.name, self);
        const want = new Map<Role, Set<string>>(
          edgesIn(spec, c.mode).map((e) => [e.to, new Set(e.classes)]),
        );
        deepStrictEqual(edgesOf(self, b, roleOf), want);
        for (const e of edgesIn(spec, c.mode))
          strictEqual(b.env[serviceBinding(e.to)]?.type, "worker");
        // The deploy's commit, as a var a secret's change keeps (config/workers.ts COMMIT_VAR).
        strictEqual(
          b.env[COMMIT_VAR]?.value,
          c.mode === "production" ? TEST_COMMIT : undefined,
        );
        deepStrictEqual(
          Object.keys(b.exports).sort(),
          [...spec.defines, ...(spec.cached ?? [])].sort(),
        );
        // Its cached entrypoints, and only those, have Workers Caching on (edge-cache.md).
        for (const e of spec.cached ?? [])
          deepStrictEqual(
            b.exports[e],
            { type: "worker", cache: { enabled: true } },
            `${spec.role}'s ${e} is a cache-enabled entrypoint`,
          );
        ok(
          b.compatibilityFlags.includes("global_fetch_strictly_public"),
          `${spec.role}: its fetch could reach the zone's other sites past Cloudflare's security settings`,
        );
        deepStrictEqual(
          b.triggers.filter((t) => t.type === "fetch").map((t) => t.pattern),
          c.mode === "production"
            ? (spec.apex ?? []).map((p) => `git.example.com${p}`)
            : [],
          "its apex routes, on the instance's host, in production only",
        );
        // No Worker on the platform's default: each declares its worst invocation's subrequests,
        // a fixed number, and its built limit is that plus the margin.
        const declared = RESOURCES[spec.role](c.mode).subrequests;
        ok(
          Number.isInteger(declared) && declared >= 0,
          `${spec.role} declares no fixed subrequest bound (${String(declared)})`,
        );
        strictEqual(
          b.limits.subrequests,
          subrequestLimit(declared),
          `${spec.role}: limits.subrequests is its declared bound plus the margin`,
        );
        // Its CPU: what it declares (a Worker on a streamed fetch's path), or the default.
        strictEqual(
          b.limits.cpuMs,
          RESOURCES[spec.role](c.mode).cpuMs,
          `${spec.role}: limits.cpuMs is its declared cpuMs`,
        );
        const crons = RESOURCES[spec.role](c.mode).crons ?? [];
        deepStrictEqual(
          b.triggers
            .filter((t) => t.type === "scheduled")
            .map((t) => t.schedule),
          crons.map((k) => k.schedule),
          "its cron triggers are the ones its resources declare",
        );
        for (const k of crons) {
          ok(
            /^\S+( \S+){4}$/.test(k.schedule),
            `${spec.role}: ${k.schedule} isn't a five-field cron`,
          );
          ok(
            k.subrequests <= declared,
            `${spec.role}: its cron makes ${String(k.subrequests)} subrequests, over its limit of ${String(declared)}`,
          );
        }
        strictEqual(
          b.env.HookLoader?.type === "worker-loader",
          spec.role === "hooks",
          "HookLoader is bound in the hooks Worker, and only there",
        );
        strictEqual(
          b.env[VERSION_BINDING]?.type === "version-metadata",
          spec.version === true,
          `${VERSION_BINDING} is bound exactly where its entry asks for it`,
        );
      });

    void it("the call graph has no cycle but engine → api, and each class has one definer", () => {
      const graph = new Map<Role, Set<Role>>();
      const definer = new Map<string, Role>();
      for (const spec of specs) {
        const b = get(spec);
        graph.set(
          spec.role,
          new Set(edgesOf(`${c.prefix}-${spec.role}`, b, roleOf).keys()),
        );
        for (const cls of Object.keys(b.exports)) {
          const other = definer.get(cls);
          ok(
            other === undefined,
            `${cls} is defined by both ${other} and ${spec.role}`,
          );
          definer.set(cls, spec.role);
        }
      }
      // The pending Workers' edges, from the data, so a cycle through them is still caught.
      for (const w of WORKERS.filter((x) => PENDING.has(x.role)))
        graph.set(w.role, new Set(edgesIn(w, c.mode).map((e) => e.to)));
      // The one edge against the order (workers.ts Edge.against): engine → api, and no other. The rest
      // is a DAG, so a deploy from the leaves never names a missing Worker but that one.
      const against = WORKERS.flatMap((w) =>
        edgesIn(w, c.mode)
          .filter((e) => e.against === true)
          .map((e) => `${w.role} → ${e.to}`),
      );
      deepStrictEqual(against, ["engine → api"]);
      graph.get("engine")?.delete("api");
      strictEqual(cycleIn(graph)?.join(" → "), undefined);
    });

    void it("each consumer's batch is within its Worker's bound", () => {
      for (const spec of specs) {
        const r = RESOURCES[spec.role](c.mode);
        for (const q of r.queues.consumers)
          ok(
            q.maxBatchSize * q.subrequestsPerMessage <= r.subrequests,
            `${spec.role}: a batch of ${q.queue} makes ${String(q.maxBatchSize)} × ${String(q.subrequestsPerMessage)} subrequests, over its bound of ${String(r.subrequests)}`,
          );
      }
    });

    void it("each queue has one consumer, and only the Workers QUEUES names send to it", () => {
      const consumers = new Map<string, Role[]>();
      const producers = new Map<string, Role[]>();
      for (const spec of specs) {
        const b = get(spec);
        for (const t of b.triggers)
          if (t.type === "queue" && t.name !== undefined)
            consumers.set(t.name, [
              ...(consumers.get(t.name) ?? []),
              spec.role,
            ]);
        for (const v of Object.values(b.env))
          if (v.type === "queue" && v.name !== undefined)
            producers.set(v.name, [
              ...(producers.get(v.name) ?? []),
              spec.role,
            ]);
      }
      const queues = new Set([
        ...consumers.keys(),
        ...producers.keys(),
        ...Object.keys(QUEUES),
      ]);
      for (const q of queues) {
        const want = QUEUES[q];
        ok(want !== undefined, `${q} isn't in config/workers.ts QUEUES`);
        deepStrictEqual(
          consumers.get(q) ?? [],
          [want.consumer],
          `${q}'s consumer`,
        );
        deepStrictEqual(
          (producers.get(q) ?? []).sort(),
          [...want.producers].sort(),
          `${q}'s producers`,
        );
      }
    });
  });
}

void it("apex routes can't take web's own pages, and required secrets are declared", () => {
  for (const w of WORKERS) {
    for (const p of w.apex ?? []) {
      ok(/^\/[^/]+/.test(p), `${w.role}: ${p} names no first segment`);
      for (const page of WEB_ONLY)
        for (const path of [page, `${page}/`, `${page}?x`])
          ok(
            !patternMatches(p, path),
            `${w.role}'s route ${p} would take ${path}`,
          );
    }
    for (const mode of ["local", "production"] as const) {
      const r = RESOURCES[w.role](mode);
      for (const s of r.required)
        ok(
          r.secrets.includes(s),
          `${w.role}: ${s} is required but not a secret`,
        );
      for (const c of r.choices) {
        ok(c.sets.length > 0, `${w.role}: ${c.purpose} offers no set`);
        for (const set of c.sets) {
          ok(set.secrets.length > 0, `${w.role}: ${set.name} is empty`);
          for (const s of set.secrets) {
            ok(
              r.secrets.includes(s),
              `${w.role}: ${s} is in ${set.name} but not a secret`,
            );
            ok(
              !r.required.includes(s),
              `${w.role}: ${s} is both required and a choice`,
            );
          }
        }
      }
    }
  }
});

void it("each D1's migrations folder exists beside its Worker and holds migrations", () => {
  // serve:system and selfhost's render apply them from there; a folder that moved leaves a D1
  // empty, and its Worker answers every write "upgrading".
  for (const w of WORKERS)
    for (const mode of ["local", "production"] as const)
      for (const d of RESOURCES[w.role](mode).d1) {
        const dir = resolve(import.meta.dirname, "..", w.dir, d.migrationsDir);
        let files: string[] = [];
        try {
          files = readdirSync(dir).filter((f) => f.endsWith(".sql"));
        } catch {
          files = [];
        }
        ok(
          files.length > 0,
          `${w.role}'s ${d.binding}: no migrations in ${d.migrationsDir}`,
        );
      }
});

void it("the Workers lib verifies as issuers hold a service ring, and no other does", () => {
  for (const w of WORKERS) {
    const r = RESOURCES[w.role]("production");
    const issuer = ISSUERS.some((i) => i === w.role);
    strictEqual(
      r.secrets.includes("SERVICE_KEYS"),
      issuer,
      issuer
        ? `${w.role} signs service claims but declares no SERVICE_KEYS`
        : `${w.role} declares SERVICE_KEYS but lib won't accept it as an issuer`,
    );
    strictEqual(
      r.secrets.includes("PRINCIPAL_KEYS"),
      w.role === "auth",
      `${w.role}: only auth holds PRINCIPAL_KEYS`,
    );
  }
});

void it("fresh rings start at k1, but the data ring at c1, as CI secrets' envelopes count", () => {
  const keys = makeKeys();
  const firstKid = (ring: string | undefined): unknown =>
    (JSON.parse(ring ?? "[]") as readonly { readonly kid?: unknown }[])[0]?.kid;
  strictEqual(firstKid(keys.shared.DATA_KEYS), "c1");
  strictEqual(firstKid(keys.shared.AUTH_SEAL_KEYS), "k1");
  strictEqual(firstKid(keys.principal), "k1");
  strictEqual(firstKid(keys.service.repo), "k1");
});

void it("every secret a Worker requires is one a deploy makes", () => {
  // engine's RUNNER_SECRET wasn't, and CI couldn't start on githost.ai (2026-12-15).
  const keys = makeKeys();
  for (const w of WORKERS)
    for (const s of RESOURCES[w.role]("production").required)
      ok(
        (keyFor(keys, w.role, s) ?? "") !== "",
        `${w.role}: nothing makes ${s}`,
      );
});

void it("an instance's secrets are refused for a half set or no set at all", () => {
  const auth = RESOURCES.auth("production");
  const has = (...s: string[]): string[] =>
    secretProblems(auth, new Set([...auth.required, ...s]));
  // githost.ai: GitHub and Google, no OIDC. A self-hoster: OIDC alone.
  deepStrictEqual(
    has(
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
    ),
    [],
  );
  deepStrictEqual(has("OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"), []);
  deepStrictEqual(
    has("OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "GITHUB_CLIENT_ID"),
    [
      "sign-in: github is half set (GITHUB_CLIENT_ID without GITHUB_CLIENT_SECRET)",
    ],
  );
  const none = has();
  strictEqual(none.length, 1);
  ok((none[0] ?? "").startsWith("sign-in needs one of: github"), none[0]);
});

void it("each directory table has one writer: only its Worker imports the module that writes it", () => {
  deepStrictEqual(directoryImportProblems(sourceFiles(ROOT)), []);
  // And the check catches both ways in: by package name, and by path into the package. (Built from
  // a template, so this file's own text names no module.)
  const from = (path: string, how: string, to: string): SourceFile => ({
    path,
    text: `${how} "${to}";`,
  });
  const pkg = (mod: string): string => `@githost/directory/${mod}`;
  deepStrictEqual(
    directoryImportProblems([
      from("apps/web/src/a.ts", "import { create } from", pkg("accounts")),
      from(
        "apps/git/src/b.ts",
        "export * from",
        `../../../packages/directory/src/${"d1"}.ts`,
      ),
      from("apps/repo/src/c.ts", "import * as Repos from", pkg("repos")),
      from("apps/api/src/d.ts", "import { repoByName } from", pkg("read")),
      from("apps/mcp/test/f.ts", "import type { D1Like } from", pkg("d1")),
      from(
        "apps/mcp/test/g.ts",
        "import { type D1Like, write } from",
        pkg("d1"),
      ),
      from("packages/lib/src/e.ts", "const f = await import(", pkg("facts")),
    ]),
    [
      `apps/web/src/a.ts imports ${pkg("accounts")}, which only auth may`,
      `apps/git/src/b.ts imports ${pkg("d1")}, which only auth and repo may`,
      `apps/mcp/test/g.ts imports ${pkg("d1")}, which only auth and repo may`,
      `packages/lib/src/e.ts imports ${pkg("facts")}, which only repo may`,
    ],
  );
});

void it("a read of the directory is built with read(), never cast to one outside its package", () => {
  deepStrictEqual(readCastProblems(sourceFiles(ROOT)), []);
  // Built from parts, so this file's own text casts nothing.
  const cast = (path: string, how: string): SourceFile => ({
    path,
    text: `import { primary } from "@githost/directory/read";\nconst q = { sql: "INSERT INTO x VALUES (1)", params: [] } ${how}<{ n: number }[]>;`,
  });
  deepStrictEqual(
    readCastProblems([
      cast("apps/api/src/a.ts", "as Read"),
      cast("apps/web/src/b.ts", "as D1.Read"),
      cast("packages/directory/src/c.ts", "as Read"),
      {
        // No directory import: another module's Read is its own.
        path: "apps/repo/src/d.ts",
        text: `export { DecisionRead as Read };\nconst y = x ${"as"} Read<T>;`,
      },
    ]),
    [
      "apps/api/src/a.ts:2 casts to the directory's Read: build it with read(), which checks it's one SELECT",
      "apps/web/src/b.ts:2 casts to the directory's Read: build it with read(), which checks it's one SELECT",
    ],
  );
});

void it("config reaches only data: an app's resources.ts, route table and CONFIG_SAFE, and no cloudflare: module", () => {
  deepStrictEqual(configReachProblems(configReach(ROOT)), []);
  deepStrictEqual(
    configReachProblems({
      modules: [
        "apps/api/resources.ts",
        "apps/api/src/routes.ts",
        "apps/api/src/acceptance/acceptance.ts",
        "packages/lib/src/route-table.ts",
      ],
      outside: ["node:fs", "cloudflare:workers"],
    }).map((p) => p.split(":")[0]),
    [
      "config reaches apps/api/src/acceptance/acceptance.ts",
      "config reaches cloudflare",
    ],
  );
});

void it("MCP_ORIGIN is the instance's own host, and an instance can't set it for one Worker", () => {
  const base = readInstance({ GITHOST_INSTANCE: instanceFile() });
  const auth = base?.workers?.auth;
  ok(base !== undefined && auth !== undefined);
  const withVars = (vars: Record<string, string>): Instance => ({
    ...base,
    host: "git.example.com",
    workers: { ...base.workers, auth: { ...auth, vars } },
  });
  strictEqual(mcpOriginOf("auth", withVars({})), "https://git.example.com");
  throws(
    () =>
      mcpOriginOf(
        "auth",
        withVars({ MCP_ORIGIN: "https://other.example.com" }),
      ),
    /comes from the instance's host/,
  );
  throws(() => mcpOriginOf("mcp", undefined), /has none/);
});

void it("OWN_HOSTS, which keys never go to, names every host the instance answers on, and only config sets it", () => {
  const base = readInstance({ GITHOST_INSTANCE: instanceFile() });
  ok(base !== undefined);
  // KeysDomain is repo's: it reads the set.
  ok(OWN_HOSTS in RESOURCES.repo("production").vars);
  const own = new Set(ownHostsOf("repo", base).split(","));
  ok(own.has(base.host), base.host);
  for (const w of WORKERS) {
    const host = base.workers?.[w.role]?.host;
    if (host !== undefined) ok(own.has(host), `${w.role}'s host ${host}`);
    if (w.www === true)
      ok(own.has("www." + (host ?? base.host)), `${w.role}'s www`);
  }
  // A sibling under its domain is another instance, not this one (#378).
  ok(!own.has("try." + base.host));
  const repo = base.workers?.repo;
  ok(repo !== undefined);
  throws(
    () =>
      ownHostsOf("repo", {
        ...base,
        workers: {
          ...base.workers,
          repo: { ...repo, vars: { OWN_HOSTS: "" } },
        },
      }),
    /comes from the instance's hosts/,
  );
  throws(() => ownHostsOf("repo", undefined), /has none/);
});

void it("no route is hidden by an earlier one of the same shape", () => {
  const tables = {
    api: Api.API_ROUTES,
    "auth's account": Auth.ACCOUNT_ROUTES,
    auth: [...Auth.PUBLIC_ROUTES, ...Auth.SERVICE_ROUTES],
    engine: Engine.ENGINE_ROUTES,
    git: Git.ROUTES,
    mcp: Mcp.MCP_ROUTES,
    "mcp's session": Mcp.SESSION_ROUTES,
    repo: Repo.SERVICE_ROUTES,
    ...Repo.OBJECT_ROUTES,
    web: Web.WEB_ROUTES,
  };
  for (const [name, routes] of Object.entries(tables))
    deepStrictEqual(hiddenRoutes(routes), [], name);
});

void it("a cycle is found, naming the Workers along it", () => {
  const g = new Map<Role, Set<Role>>([
    ["web", new Set<Role>(["git"])],
    ["git", new Set<Role>(["repo"])],
    ["repo", new Set<Role>(["auth"])],
    ["auth", new Set<Role>(["repo"])],
  ]);
  strictEqual(cycleIn(g)?.join(" → "), "repo → auth → repo");
  g.set("auth", new Set());
  strictEqual(cycleIn(g), undefined);
});
