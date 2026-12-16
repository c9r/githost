// The instance's own repository (`pnpm selfhost --instance <dir>`): a private checkout holding what
// a deploy needs that isn't a secret, so a machine holding no secrets can redeploy the instance.
//
//   githost.config.jsonc   the settings `--config` reads (scripts/selfhost/config.ts)
//   public.json            { "host": "<host>", "vars": { NAME: value } }: every var the deploy
//                          derives from the instance's keys, the public halves of its key rings
//                          (KEY_VARS). Nothing in it is secret.
//
// The operator's deploy (with `--secrets-dir`) writes public.json from the keys it keeps; the
// operator commits it. A deploy without `--secrets-dir` reads it, gives its vars, and declares each
// Worker's secrets by name only, so Cloudflare keeps the values each Worker already has. It mints
// nothing, so it refuses what only the operator's deploy can fix: a public half that isn't what the
// Worker has live (a rotation or a lost file), a key the live Worker doesn't have yet, a secret a
// Worker needs and doesn't have.
//
// The pure parts are here; selfhost-system.ts does the reading. Node built-ins only.
import {
  secretProblems,
  type WorkerResources,
} from "../../config/resources.ts";
import type { LiveVersion } from "./drops.ts";

/** The file in the instance repository that holds the public vars. */
export const PUBLIC_FILE = "public.json";
/** The settings file in the instance repository. */
export const CONFIG_FILE = "githost.config.jsonc";

/**
 * The vars a deploy derives from the instance's keys (config/keys.ts `keyFor`): the public halves
 * of its rings. instance-repo.test.ts holds this list to what keyFor gives the Workers' vars.
 */
export const KEY_VARS: readonly string[] = [
  "CLAUDE_PUBLIC_KEYS",
  "KEYS_PUBLIC_KEYS",
  "PRINCIPAL_PUBLIC_KEYS",
  "SERVICE_PUBLIC_KEYS",
  "VAPID_PUBLIC_KEY",
];

/** public.json. */
export interface PublicFile {
  /** The instance's hostname, so one instance's file never deploys another. */
  host: string;
  /** Each KEY_VARS var, by name. */
  vars: Record<string, string>;
}

/** public.json's text: keys sorted, so a deploy that changes nothing leaves the file as it was. */
export function publicFileText(p: PublicFile): string {
  const vars: Record<string, string> = {};
  for (const k of Object.keys(p.vars).sort()) vars[k] = p.vars[k]!;
  return `${JSON.stringify({ host: p.host, vars }, null, 2)}\n`;
}

/** public.json from its text. Throws, naming `path`, when it isn't that shape. */
export function parsePublicFile(text: string, path: string): PublicFile {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new Error(`${path} isn't JSON: ${(e as Error).message}`);
  }
  const o = v as { host?: unknown; vars?: unknown };
  if (typeof o !== "object" || o === null || typeof o.host !== "string")
    throw new Error(`${path} has no "host"`);
  if (typeof o.vars !== "object" || o.vars === null || Array.isArray(o.vars))
    throw new Error(`${path} has no "vars" object`);
  const vars: Record<string, string> = {};
  for (const [k, x] of Object.entries(o.vars)) {
    if (!KEY_VARS.includes(k))
      throw new Error(
        `${path}: ${k} isn't a var a deploy derives from keys (${KEY_VARS.join(", ")})`,
      );
    if (typeof x !== "string" || x === "")
      throw new Error(`${path}: ${k} isn't a non-empty string`);
    vars[k] = x;
  }
  return { host: o.host, vars };
}

/** What one live Worker has, as far as a redeploy without secrets goes. */
export interface LiveBindings {
  /** The secrets every serving version has, by name. */
  secrets: Set<string>;
  /** Each var's value in each serving version; undefined where a version hasn't it. */
  vars: Map<string, (string | undefined)[]>;
}

/** A live Worker's secrets and vars, from the versions it serves (scripts/selfhost/drops.ts). */
export function liveBindings(versions: readonly LiveVersion[]): LiveBindings {
  const per = versions.map((v) => v.bindings ?? []);
  const secretsOf = (bs: (typeof per)[number]) =>
    new Set(
      bs.filter((b) => b.type === "secret_text").map((b) => b.name ?? ""),
    );
  const sets = per.map(secretsOf);
  const secrets = new Set(
    [...(sets[0] ?? [])].filter((s) => s !== "" && sets.every((x) => x.has(s))),
  );
  const vars = new Map<string, (string | undefined)[]>();
  const names = new Set(
    per.flatMap((bs) =>
      bs.filter((b) => b.type === "plain_text").map((b) => b.name ?? ""),
    ),
  );
  for (const n of names) {
    if (n === "") continue;
    vars.set(
      n,
      per.map(
        (bs) => bs.find((b) => b.type === "plain_text" && b.name === n)?.text,
      ),
    );
  }
  return { secrets, vars };
}

/**
 * Why `want` (the key vars one Worker is given) isn't what that Worker has live: each var whose
 * value differs, or that it hasn't got (a new key), or the Worker not being deployed at all. Each
 * names the Worker and the var. Empty when every one matches.
 */
export function integrityProblems(
  worker: string,
  want: Readonly<Record<string, string>>,
  live: LiveBindings | undefined,
): string[] {
  const names = Object.keys(want).sort();
  if (names.length === 0) return [];
  if (live === undefined)
    return [
      `${worker} isn't deployed, so its keys (${names.join(", ")}) can't be checked: deploy it first with the operator's deploy (--secrets-dir)`,
    ];
  const out: string[] = [];
  for (const n of names) {
    const values = live.vars.get(n);
    if (values === undefined || values.some((v) => v === undefined))
      out.push(
        `${worker} has no ${n} live: a new key, which only the operator's deploy (--secrets-dir) makes`,
      );
    else if (values.some((v) => v !== want[n]))
      out.push(
        `${n} in ${PUBLIC_FILE} isn't what ${worker} has live: run the operator's deploy (--secrets-dir --instance) to bring ${PUBLIC_FILE} up to date`,
      );
  }
  return out;
}

/**
 * The secrets to declare for one Worker, with no values: the ones its spec lists that it has live,
 * which Cloudflare keeps. `need` names more that this deploy can't go without (R2's credentials for
 * the packs bucket, ACCEPTANCE_TOKEN with --acceptance). `problems` names each the Worker needs and
 * hasn't got, as secretProblems (config/resources.ts) and `need` say.
 */
export function secretsToDeclare(
  worker: string,
  spec: WorkerResources,
  live: ReadonlySet<string>,
  need: readonly string[] = [],
): { declare: string[]; problems: string[] } {
  const declare = spec.secrets.filter((s) => live.has(s));
  const have = new Set(declare);
  const problems = secretProblems(spec, have).map(
    (p) =>
      `${worker}: ${p}; set it with the operator's deploy (--secrets-dir)`,
  );
  for (const s of need)
    if (spec.secrets.includes(s) && !have.has(s))
      problems.push(
        `${worker} has no ${s}; set it with the operator's deploy (--secrets-dir)`,
      );
  return { declare, problems };
}

/** The files of `git status --porcelain`'s output: what isn't committed. */
export function uncommitted(porcelain: string): string[] {
  return porcelain
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => l.slice(3));
}
