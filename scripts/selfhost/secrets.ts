// The instance's secrets folder: every secret value `pnpm selfhost` generates or is given, kept on
// the operator's machine, because Cloudflare never hands a secret back. Losing some is harmless
// (ADMIN_CLAIM is remade with --new-claim); losing others is not: DATA_KEYS wraps every stored CI
// secret, AUTH_SEAL_KEYS seals every session. So each value is written here before the deploy that
// uploads it, and the folder is the one place to restore or rotate from.
//
// One file per Worker, `<worker>.json` by its role, holding the values that Worker has: a secret
// several Workers share (IMAGE_PROXY_KEYS) is in each of their files, the same value.
//
// Outside the checkout (refused inside it, so no commit or backup of the checkout can carry it):
// by default $XDG_CONFIG_HOME/githost/secrets/<hostname>/ (~/.config/…), --secrets-dir otherwise.
// The folder is mode 700, its files 600. docs/selfhost/index.md "Secrets" says to keep it, or a
// password manager's copy, apart from the instance's backups. Node built-ins only.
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

/** One Worker's values, by secret name. */
export type SecretValues = Record<string, string>;

const README = (host: string) => `# githost secrets for ${host}

Written by \`pnpm selfhost\`. Each <worker>.json holds every secret value it generated or was
given for that Worker of this instance, by name; a secret several Workers share is in each of their
files. Cloudflare never returns a secret's value, so this folder is the only copy. Some can't be
remade without loss: DATA_KEYS opens every CI secret stored on the instance, AUTH_SEAL_KEYS seals
every session, VAPID_KEYS is what push subscriptions were made with.

- Keep this folder private (it is mode 700, its files 600), and keep a copy in a password manager.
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

/** The folder's values, by Worker (its file's name); none when it doesn't exist yet. */
export function loadSecrets(dir: string): Record<string, SecretValues> {
  if (!existsSync(dir)) return {};
  const all: Record<string, SecretValues> = {};
  for (const f of readdirSync(dir))
    if (f.endsWith(".json"))
      all[f.slice(0, -".json".length)] = JSON.parse(
        readFileSync(join(dir, f), "utf8"),
      ) as SecretValues;
  return all;
}

/**
 * Add each Worker's `values` to its file (never removing one), private to this user. Each file is
 * written to a temporary one and renamed, so a run stopped partway leaves the old file or the new.
 */
export function keepSecrets(
  dir: string,
  host: string,
  values: Record<string, SecretValues>,
): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const before = loadSecrets(dir);
  for (const [worker, v] of Object.entries(values)) {
    if (Object.keys(v).length === 0) continue;
    const f = join(dir, `${worker}.json`);
    const tmp = `${f}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({ ...before[worker], ...v }, null, 2) + "\n",
      { mode: 0o600 },
    );
    chmodSync(tmp, 0o600);
    renameSync(tmp, f);
  }
  const readme = join(dir, "README.md");
  if (!existsSync(readme)) writeFileSync(readme, README(host), { mode: 0o600 });
}
