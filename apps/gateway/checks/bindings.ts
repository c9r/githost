// Binding parity: every binding the gateway's code names (src/bindings.ts, which budget.ts counts
// by) exists in each config it's built with, and the config binds nothing the code doesn't name.
// Production once shipped without HookLoader because two hand-kept configs drifted; this builds
// the one config in each mode, as cf does, and reads what it produced.
//
// The cases: local (serve, tests), and an instance as scripts/selfhost renders one (prefixed
// names, pinned images), with hooks on and off. Web's own config is checked too:
// it binds nothing back to the gateway, which reaches it one way (carrier.md).
//
// Node, not the Workers pool: it runs `cf build`. Run with `pnpm check:bindings` in apps/gateway.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { deepStrictEqual, ok } from "node:assert/strict";
import { BINDINGS } from "../src/bindings.ts";
import { resources, type GatewayResources } from "../resources.ts";

const GATEWAY = resolve(import.meta.dirname, "..");
const WEB = resolve(GATEWAY, "../web");
const scratch = mkdtempSync(join(tmpdir(), "githost-bindings-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A built Worker's bindings, by name, with their type. */
interface Built {
  readonly name: string;
  readonly env: Readonly<
    Record<string, { readonly type: string; readonly worker?: string }>
  >;
}

/** Builds `dir` in `mode` (with GITHOST_INSTANCE when given) and reads its Worker's config. */
function build(
  dir: string,
  mode: string | undefined,
  instance?: string,
): Built {
  // Astro's build otherwise writes its telemetry settings outside the repository.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ASTRO_TELEMETRY_DISABLED: "1",
  };
  if (instance !== undefined) env.GITHOST_INSTANCE = instance;
  else delete env.GITHOST_INSTANCE;
  const args = [
    "cf",
    "build",
    "--quiet",
    ...(mode !== undefined ? ["--mode", mode] : []),
  ];
  execFileSync("npx", args, { cwd: dir, env, stdio: "pipe" });
  const text = readFileSync(
    join(dir, ".cloudflare/output/v1/workers/default/worker.config.json"),
    "utf8",
  );
  const parsed: unknown = JSON.parse(text);
  ok(
    typeof parsed === "object" &&
      parsed !== null &&
      "env" in parsed &&
      "name" in parsed,
  );
  return parsed as Built;
}

/** An instance as scripts/selfhost resolves one: prefixed names, images pinned by digest. */
function instanceFile(hooks = true): string {
  const r = resources("production");
  const rn = (n: string) => n.replace(/^githost-/, "t1-");
  const resolved: GatewayResources = {
    ...r,
    d1: r.d1.map((d) => ({
      ...d,
      name: rn(d.name),
      id: "00000000-0000-0000-0000-000000000001",
    })),
    r2: r.r2.map((b) => ({ ...b, name: rn(b.name) })),
    queues: {
      producers: r.queues.producers.map((q) => ({ ...q, queue: rn(q.queue) })),
      consumers: r.queues.consumers.map((q) => ({
        ...q,
        queue: rn(q.queue),
        deadLetterQueue:
          q.deadLetterQueue === undefined ? undefined : rn(q.deadLetterQueue),
      })),
    },
    containers: r.containers.map((c) => ({
      ...c,
      name: rn(c.name),
      image: `registry.cloudflare.com/t1/${c.key}@sha256:${"0".repeat(64)}`,
    })),
    services: r.services.map((s) => ({ ...s, service: rn(s.service) })),
  };
  const path = join(scratch, `instance-${hooks ? "hooks" : "nohooks"}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      gateway: "t1-gateway",
      web: "t1-web",
      host: "git.t1.invalid",
      vars: {},
      withWeb: true,
      hooks,
      resources: resolved,
    }),
  );
  return path;
}

/** The bindings a build has, leaving out plain vars and secrets, which aren't BINDINGS. */
function objectBindings(b: Built): string[] {
  return Object.entries(b.env)
    .filter(
      ([, v]) => v.type !== "text" && v.type !== "secret" && v.type !== "json",
    )
    .map(([k]) => k)
    .sort();
}

/** Container classes' bindings, production's only: locally the engine and runner are processes. */
const CONTAINER_BINDINGS = resources("production").containers.map(
  (c) => c.binding,
);

void describe("the gateway binds what its code names, in every mode", () => {
  const named = Object.keys(BINDINGS).sort();
  const cases: readonly (readonly [string, () => Built, readonly string[]])[] =
    [
      ["local", () => build(GATEWAY, "local"), CONTAINER_BINDINGS],
      // Without Docker a Dockerfile image can't build, so production is checked as an instance.
      [
        "a selfhost instance (production)",
        () => build(GATEWAY, "production", instanceFile()),
        [],
      ],
      // An instance that turned hooks off binds no Worker Loader (Dynamic Workers bill per use).
      [
        "a selfhost instance with hooks off",
        () => build(GATEWAY, "production", instanceFile(false)),
        ["HookLoader"],
      ],
    ];
  for (const [label, built, absent] of cases)
    void it(label, () => {
      const b = built();
      deepStrictEqual(
        objectBindings(b),
        named.filter((n) => !absent.includes(n)),
      );
    });
});

void describe("web binds nothing back to the gateway", () => {
  // Web builds without a mode (Vite refuses "local"); an instance differs only in names.
  for (const [label, instance] of [
    ["as built", undefined],
    ["as a selfhost instance", "instance"],
  ] as const)
    void it(label, () => {
      const b = build(
        WEB,
        undefined,
        instance === undefined ? undefined : instanceFile(),
      );
      const back = Object.entries(b.env).filter(
        ([, v]) =>
          v.type === "worker" &&
          v.worker !== undefined &&
          /gateway$/.test(v.worker),
      );
      deepStrictEqual(back, []);
    });
});
