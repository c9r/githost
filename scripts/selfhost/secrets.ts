// The secrets folder: every secret value a githost instance runs with, kept on the operator's
// machine, because Cloudflare never hands a secret back. Nothing about a secret is committed.
//
// One folder, outside every checkout: $XDG_CONFIG_HOME/githost/secrets/ (~/.config/…), or
// --secrets-dir. The folder is mode 700, its files 600. Each Worker has one env file per
// environment, `githost-<worker>.<env>.env` (dev and prod), of `NAME=value` lines:
//   - githost-auth.<env>.env: the sign-in providers' credentials, which the operator writes from
//     each provider's app registration: GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET, GOOGLE_…,
//     OIDC_…. A provider is on when both of its keys are there. Stripe's two secrets go here too
//     (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET): auth is the Worker that bills, and like the
//     providers' they come from the operator's own registration, never made by `pnpm selfhost`.
//   - githost-gateway.<env>.env: the keys `pnpm selfhost` makes for the gateway (AUTH_SECRET,
//     VAPID_KEYS and the rest), written before the deploy that uploads them.
// A README in the folder says what each file is and what reads it; `pnpm selfhost` refreshes it.
//
// Nothing here prints a value. Node built-ins only.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

/** The environments a Worker's secrets are kept for. */
export type SecretsEnv = "dev" | "staging" | "prod";

/** Every environment a folder can keep files for: each instance's keys stay in its own. */
export const SECRETS_ENVS: readonly SecretsEnv[] = ["dev", "staging", "prod"];

/** Values by name. */
export type SecretValues = Record<string, string>;

/** Where the folder is by default: outside any checkout, under the user's config. */
export function defaultSecretsDir(): string {
  const base =
    process.env.XDG_CONFIG_HOME !== undefined &&
    process.env.XDG_CONFIG_HOME !== ""
      ? process.env.XDG_CONFIG_HOME
      : join(homedir(), ".config");
  return join(base, "githost", "secrets");
}

/** A Worker's env file's name: `githost-auth.prod.env`. */
export const envFileName = (worker: string, env: SecretsEnv): string =>
  `githost-${worker}.${env}.env`;

/** Is `dir` inside `checkout`? */
export function inside(dir: string, checkout: string): boolean {
  const r = relative(resolve(checkout), resolve(dir));
  return r === "" || (!r.startsWith("..") && !r.startsWith("/"));
}

/**
 * An env file's values; none when it doesn't exist. `NAME=value` lines; blank lines and `#`
 * comments are skipped, `export ` is allowed, and a value in matching quotes loses them.
 */
export function readEnvFile(path: string): SecretValues {
  if (!existsSync(path)) return {};
  const out: SecretValues = {};
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m === null) continue;
    let v = m[2] ?? "";
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0])
      v = v.slice(1, -1);
    out[m[1] ?? ""] = v;
  }
  return out;
}

/**
 * Add `values` to an env file (never removing one), private to this user. Written to a temporary
 * file and renamed, so a run stopped partway leaves the old file or the new one, never half.
 */
export function writeEnvFile(path: string, values: SecretValues): void {
  const dir = resolve(path, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const all = { ...readEnvFile(path), ...values };
  for (const [k, v] of Object.entries(all))
    if (/[\r\n]/.test(v)) throw new Error(`${k}: a value can't span lines`);
  const tmp = `${path}.tmp`;
  writeFileSync(
    tmp,
    Object.entries(all)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(""),
    { mode: 0o600 },
  );
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** A sign-in provider's credentials, as the auth env file names them. */
export interface ProviderKeys {
  id: "github" | "google" | "oidc";
  clientId: string;
  clientSecret: string;
}

export const PROVIDER_KEYS: readonly ProviderKeys[] = [
  {
    id: "github",
    clientId: "GITHUB_CLIENT_ID",
    clientSecret: "GITHUB_CLIENT_SECRET",
  },
  {
    id: "google",
    clientId: "GOOGLE_CLIENT_ID",
    clientSecret: "GOOGLE_CLIENT_SECRET",
  },
  {
    id: "oidc",
    clientId: "OIDC_CLIENT_ID",
    clientSecret: "OIDC_CLIENT_SECRET",
  },
];

/**
 * The providers that are on (both keys present), with their values, or why the file can't be
 * used: one key of a pair without the other.
 */
export function providerCredentials(
  file: string,
):
  | { on: { keys: ProviderKeys; id: string; secret: string }[] }
  | { error: string } {
  const values = readEnvFile(file);
  const on: { keys: ProviderKeys; id: string; secret: string }[] = [];
  for (const p of PROVIDER_KEYS) {
    const id = values[p.clientId] ?? "";
    const secret = values[p.clientSecret] ?? "";
    if (id === "" && secret === "") continue;
    if (id === "" || secret === "")
      return {
        error: `${file} has ${id !== "" ? p.clientId : p.clientSecret} but not ${id !== "" ? p.clientSecret : p.clientId}: ${p.id} sign-in needs both (or neither, to leave it off).`,
      };
    on.push({ keys: p, id, secret });
  }
  return { on };
}

/** Stripe's secrets, as the auth env file names them: the auth Worker declares both. */
export const STRIPE_KEYS = [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
] as const;

/**
 * Stripe's two secrets from the auth env file, or none when neither is there (billing stays off),
 * or why the file can't be used: one without the other. A half pair is refused rather than
 * uploaded because billing needs both, and a deploy that set one would look like billing was on.
 */
export function stripeCredentials(
  file: string,
): { values: Record<string, string> } | { error: string } {
  const values = readEnvFile(file);
  const [key, hook] = STRIPE_KEYS;
  const k = values[key] ?? "";
  const h = values[hook] ?? "";
  if (k === "" && h === "") return { values: {} };
  if (k === "" || h === "")
    return {
      error: `${file} has ${k !== "" ? key : hook} but not ${k !== "" ? hook : key}: billing needs both (or neither, to leave it off).`,
    };
  return { values: { [key]: k, [hook]: h } };
}

/** What each file in the folder is, for its README. */
const KNOWN: { match: RegExp; what: string; readBy: string }[] = [
  {
    match: /^githost-auth\.(dev|staging|prod)\.env$/,
    what: "One environment's sign-in providers' client ids and secrets (GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GOOGLE_…, OIDC_…), from each provider's app registration; a provider is on when both of its keys are here. Optionally Stripe's STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET, both or neither.",
    readBy:
      "`pnpm selfhost --env <env>`, which sets them as the auth Worker's secrets. dev: local runs.",
  },
  {
    match: /^githost-gateway\.(dev|staging|prod)\.env$/,
    what: "The gateway's keys, made by `pnpm selfhost`, and HOST, the hostname this environment belongs to: INTERNAL_SECRET, AUTH_SECRET, JOB_TOKEN_KEYS, VAPID_KEYS, and ADMIN_CLAIM and ACCEPTANCE_TOKEN when issued. AUTH_SECRET signs every session and VAPID_KEYS is what push subscriptions were made with: lose them and every session or subscription goes too.",
    readBy: "`pnpm selfhost`, which uploads them to the gateway Worker.",
  },
  {
    match: /^githost-[a-z]+\.(dev|staging|prod)\.env$/,
    what: "One Worker's secrets for one environment.",
    readBy: "`pnpm selfhost` (prod, staging) and local runs (dev).",
  },
  {
    match: /^google-oauth-(dev|staging|prod)\.json$/,
    what: "Google's OAuth client, as downloaded from Google Cloud.",
    readBy:
      "Nothing: kept for reference. Its id and secret are in githost-auth.<env>.env.",
  },
];

const README_MARK = "<!-- written by pnpm selfhost; it rewrites this file -->";

/**
 * The folder's README: a table of each file, what it is and what reads it. Rewritten only when
 * `pnpm selfhost` wrote it, so an operator's own README is left alone.
 */
export function refreshReadme(dir: string): void {
  const f = join(dir, "README.md");
  if (existsSync(f) && !readFileSync(f, "utf8").includes(README_MARK)) return;
  const rows = readdirSync(dir)
    .filter((n) => n !== "README.md" && !n.endsWith(".tmp"))
    .sort()
    .map((n) => {
      const k = KNOWN.find((x) => x.match.test(n));
      return `| ${n} | ${k?.what ?? "Not githost's."} | ${k?.readBy ?? ""} |`;
    });
  writeFileSync(
    f,
    `${README_MARK}
# githost secrets

Every secret value githost's Workers run with, one env file per Worker per environment. Cloudflare
never returns a secret's value, so this folder is the only copy. Nothing in it is committed anywhere.

- Keep it private (the folder is mode 700, its files 600), and a copy in a password manager.
- Keep it apart from the instance's backups (\`pnpm backup\`): a backup that carries its own keys
  protects nothing.
- \`pnpm selfhost\` reads it on every run, adds the keys it makes, and never deletes a value.
- Production keys are never the dev ones.

| File | What it is | What reads it |
| --- | --- | --- |
${rows.join("\n")}
`,
    { mode: 0o600 },
  );
  chmodSync(f, 0o600);
}
