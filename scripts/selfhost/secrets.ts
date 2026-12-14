// The instance's secrets folder: every secret value `pnpm selfhost` generates or is given, kept on
// the operator's machine, because Cloudflare never hands a secret back. Losing some is harmless
// (a new SETUP_TOKEN is made every run); losing others is not: CI_SECRETS_KEYS wraps every stored CI
// secret, and AUTH_SECRET signs every session. So each value is written here before the deploy that
// uploads it, and the folder is the one place to restore or rotate from.
//
// Outside the checkout (refused inside it, so no commit or backup of the checkout can carry it):
// by default $XDG_CONFIG_HOME/githost/secrets/<hostname>/ (~/.config/…), --secrets-dir otherwise.
// The folder is mode 700, the file 600. docs/selfhost/index.md "Secrets" says to keep it, or a
// password manager's copy, apart from the instance's backups. Node built-ins only.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

/** The gateway's values, by secret name. */
export type SecretValues = Record<string, string>;

/** Run-scoped secrets: made fresh every run, so never kept. */
export const NOT_KEPT = new Set(["SETUP_TOKEN"]);

const FILE = "gateway.json";

const README = (host: string) => `# githost secrets for ${host}

Written by \`pnpm selfhost\`. ${FILE} holds every secret value it generated or was given for this
instance's gateway Worker, by name. Cloudflare never returns a secret's value, so this folder is the
only copy. Some can't be remade without loss: CI_SECRETS_KEYS opens every CI secret stored on the
instance, AUTH_SECRET signs every session, VAPID_KEYS is what push subscriptions were made with.

- Keep this folder private (it is mode 700, the file 600), and keep a copy in a password manager.
- Keep it apart from the instance's backups (\`pnpm backup\`): a backup that carries its own keys
  protects nothing.
- \`pnpm selfhost\` reads it on every run and adds to it; it never deletes a value. To move the
  instance to another machine, copy this folder there and pass --secrets-dir, or put it at the
  default path.
`;

/** Where an instance's folder is by default: outside any checkout, under the user's config. */
export function defaultSecretsDir(host: string): string {
  const base =
    process.env.XDG_CONFIG_HOME !== undefined &&
    process.env.XDG_CONFIG_HOME !== ""
      ? process.env.XDG_CONFIG_HOME
      : join(homedir(), ".config");
  return join(base, "githost", "secrets", host);
}

/** Is `dir` inside `checkout`? */
export function inside(dir: string, checkout: string): boolean {
  const r = relative(resolve(checkout), resolve(dir));
  return r === "" || (!r.startsWith("..") && !r.startsWith("/"));
}

/** The folder's values; none when it doesn't exist yet. */
export function loadSecrets(dir: string): SecretValues {
  const f = join(dir, FILE);
  if (!existsSync(f)) return {};
  return JSON.parse(readFileSync(f, "utf8")) as SecretValues;
}

/**
 * Add `values` to the folder (never removing one), private to this user. Written to a temporary
 * file and renamed, so a run stopped partway leaves the old file or the new one, never half.
 */
export function keepSecrets(
  dir: string,
  host: string,
  values: SecretValues,
): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const kept = { ...loadSecrets(dir) };
  for (const [k, v] of Object.entries(values))
    if (!NOT_KEPT.has(k)) kept[k] = v;
  const f = join(dir, FILE);
  const tmp = `${f}.tmp`;
  writeFileSync(tmp, JSON.stringify(kept, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, f);
  const readme = join(dir, "README.md");
  if (!existsSync(readme))
    writeFileSync(readme, README(host), { mode: 0o600 });
}
