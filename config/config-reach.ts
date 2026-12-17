// What config reaches (program design/worker-config.md, "What config may import"): config/ and each
// apps/<role>/resources.ts are read by Node (check:workers, selfhost, serve) and by every app's tsc,
// so everything they value-import must be plain data that any of those can load and type-check. From
// an app, that is its resources.ts, its route table (src/routes.ts) and the modules listed in
// CONFIG_SAFE; any other module of an app is reached by `import type` only. @githost/lib is shared by
// design and may be reached. Nothing reached imports a cloudflare: module. check.ts holds the tree to
// this.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** App modules beyond resources.ts and src/routes.ts that config may value-import: data only. */
export const CONFIG_SAFE: readonly string[] = [
  // Sign-in's provider pairs, from which auth's resources.ts builds its secret choice.
  "apps/auth/src/signin/providers.ts",
  // web's page Budget, which its route table bounds every page by.
  "apps/web/src/lib/budget.ts",
  // The service claim repo's pack-job routes accept, which their table names.
  "apps/repo/src/packs/jobs.ts",
  // How long a role may be held and how many are told at once, which repo's routes state bounds by.
  "apps/repo/src/tenant/reach/reach-askers.ts",
  // A clone's flight bounds (@githost/engine/flights), which repo's git table states the follow's
  // subrequests and invocations by: constants and one pure function, importing nothing.
  "apps/engine/src/flight-bounds.ts",
];

/**
 * A Domain's own route table, which an app's src/routes.ts gathers (repo's `<aspect>/<aspect>-routes.ts`
 * and `-table.ts`): data, and held to it like the rest, since nothing reached may import a
 * cloudflare: module.
 */
const DOMAIN_TABLE = /^src\/[^/]+\/[^/]+-(?:routes|table)\.ts$/;

const VALUE_IMPORT =
  /^\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\bfrom\s*)?["']([^"']+)["']/gm;

/** Where a value import of `spec` from `from` leads within the tree, if it does. */
function resolveImport(
  root: string,
  packages: ReadonlyMap<string, string>,
  from: string,
  spec: string,
): string | undefined {
  if (spec.startsWith(".")) {
    const r = relative(root, resolve(root, dirname(from), spec));
    return existsSync(join(root, r)) ? r : undefined;
  }
  const m = /^(@githost\/[^/]+)(?:\/(.+))?$/.exec(spec);
  const dir = m?.[1] === undefined ? undefined : packages.get(m[1]);
  if (m === null || dir === undefined) return undefined;
  const manifest: unknown = JSON.parse(
    readFileSync(join(root, dir, "package.json"), "utf8"),
  );
  const exportsField: unknown =
    typeof manifest === "object" && manifest !== null
      ? Reflect.get(manifest, "exports")
      : undefined;
  const target: unknown =
    typeof exportsField === "object" && exportsField !== null
      ? Reflect.get(exportsField, m[2] === undefined ? "." : "./" + m[2])
      : undefined;
  const file: unknown =
    typeof target === "object" && target !== null
      ? (Reflect.get(target, "types") ?? Reflect.get(target, "default"))
      : target;
  return typeof file === "string" ? join(dir, file) : undefined;
}

/** The workspace's packages by name: apps/* and packages/*. */
function workspacePackages(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const top of ["apps", "packages"])
    for (const d of readdirSync(join(root, top))) {
      const file = join(root, top, d, "package.json");
      if (!existsSync(file)) continue;
      const name: unknown = Reflect.get(
        JSON.parse(readFileSync(file, "utf8")) as object,
        "name",
      );
      if (typeof name === "string") out.set(name, join(top, d));
    }
  return out;
}

/** Every module config/ and apps/*\/resources.ts value-import, transitively, and the outside specifiers. */
export function configReach(root: string): {
  readonly modules: readonly string[];
  readonly outside: readonly string[];
} {
  const packages = workspacePackages(root);
  const queue: string[] = [];
  for (const f of readdirSync(join(root, "config")))
    if (f.endsWith(".ts") && f !== "check.ts") queue.push("config/" + f);
  for (const d of readdirSync(join(root, "apps")))
    if (existsSync(join(root, "apps", d, "resources.ts")))
      queue.push(`apps/${d}/resources.ts`);
  const seen = new Set<string>();
  const outside = new Set<string>();
  for (let f = queue.pop(); f !== undefined; f = queue.pop()) {
    if (seen.has(f)) continue;
    seen.add(f);
    const text = readFileSync(join(root, f), "utf8").replace(/\/\/.*$/gm, "");
    for (const m of text.matchAll(VALUE_IMPORT)) {
      const spec = m[1] ?? "";
      const to = resolveImport(root, packages, f, spec);
      if (to === undefined) outside.add(spec);
      else queue.push(to);
    }
  }
  return { modules: [...seen].sort(), outside: [...outside].sort() };
}

/** Why `modules` and `outside` break the rule, as words; empty when they don't. */
export function configReachProblems(reach: {
  readonly modules: readonly string[];
  readonly outside: readonly string[];
}): string[] {
  const out: string[] = [];
  for (const m of reach.modules) {
    const app = /^apps\/[^/]+\/(.+)$/.exec(m)?.[1];
    if (
      app !== undefined &&
      app !== "resources.ts" &&
      app !== "src/routes.ts" &&
      !DOMAIN_TABLE.test(app) &&
      !CONFIG_SAFE.includes(m)
    )
      out.push(
        `config reaches ${m}: from an app, config value-imports only resources.ts, src/routes.ts, the Domain tables it gathers and CONFIG_SAFE (import types, or move the data into the route table)`,
      );
  }
  for (const s of reach.outside)
    if (s.startsWith("cloudflare:"))
      out.push(`config reaches ${s}, which only the Workers runtime has`);
  return out;
}
