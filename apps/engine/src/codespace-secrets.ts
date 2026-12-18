// The codespace secrets an agent's container starts with (program projects/keys/notebooks/codespace-secrets.md):
// asked of api's POST /api/runner/secrets as the container's runner (agent-githost.ts callAs: the engine's
// claim for this container alone), opened here with KEYS_PRIVATE_KEYS, and put in the start's environment.
//
// - Each value goes in env under its name, and the name in GITHOST_SECRET_ENV (space-separated, as
//   GITHOST_PASS_ENV), never in GITHOST_PASS_ENV: githostd gives these to processes only and never writes them
//   to a settings file (runner-cloud). Nothing else of a value leaves this module, and no log names one: names only.
// - A held-back secret (MECHANISMS.md §9) comes with no box: its stand-in goes in env, made here as a saved key's is
//   (agent-keys.ts keysFor), and its hosts go on the key door, which asks secret-use.ts per request. One that
//   can't be made a stand-in fails closed: neither a value nor a stand-in.
// - Under Remote Control, ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN are left out (Remote Control won't start
//   with either set), as auth's answer says it's on.
// - A name lib's one rule refuses (secret-names.ts) is left out, as the store refuses it as a value is set.
// - A box that doesn't open, or one for no scope, is left out and named in the log. A list that can't be had
//   starts the container without secrets: its programs then fail as they would without them, and nothing leaks.
//
// Subrequests: one, at a start.
import { refusedInMachine, secretName } from "@githost/lib/secret-names";
import { openBox } from "@githost/lib/sealed-box";
import * as AgentGithost from "./agent-githost.ts";
import * as AgentKeys from "./agent-keys.ts";

/** The names that take Remote Control's place in Claude Code, so a container under it never has them. */
const NOT_UNDER_REMOTE_CONTROL: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
]);

/**
 * Why a secret's name can't be a variable in the container, or null when it can. The third layer, after the
 * store's PUT and githostd (rev-auth): lib's one rule (secret-names.ts: GitHub's, and none a machine reads for
 * something else, but the standard Claude names), and a variable the key door sets for trust (agent-keys.ts
 * TRUST_ENV), whether or not this start has keys. A held-back secret's stand-in keeps its name too.
 */
function refused(name: string): string | null {
  const named = secretName(name);
  if ("refused" in named || named.name !== name) return "not a variable's name";
  if (name in AgentKeys.TRUST_ENV) return "the key door's own";
  return refusedInMachine(name);
}

/** What a box is sealed for: as repo's codespaces.ts boxContext (the engine depends on lib only). */
const boxContext = (scope: string, name: string): string =>
  "codespace-secret " + scope + " " + name;

const SCOPE = /^[ra][1-9]\d*$/;

interface StartSecrets {
  /** Each value by its name, and GITHOST_SECRET_ENV naming them; empty when there are none. */
  readonly env: Readonly<Record<string, string>>;
  readonly secretNames: readonly string[];
  /**
   * The person whose user-level secrets went in, from their scope `a<P>`; null when none did. Whoever else
   * asks to open this machine is refused (container-domain's SECRETS_OF): it holds that person's secrets.
   */
  readonly userOf: number | null;
  /** The held-back ones, as the key door takes them: a stand-in each, toward its hosts only. */
  readonly held: readonly AgentKeys.HeldKey[];
}

const NONE: StartSecrets = { env: {}, secretNames: [], userOf: null, held: [] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One entry of the answer, read with care: anything else is left out. */
interface Entry {
  readonly name: string;
  readonly scope: string;
  readonly level: string;
  readonly box: string | null;
  /** A held-back secret's: its stand-in id, shape and hosts; null for a plain one. */
  readonly standIn: AgentKeys.HeldKey | null;
}

/** A held-back entry's stand-in, read with care: undefined for one of no known form, which is left out. */
function heldOf(name: string, raw: unknown): AgentKeys.HeldKey | undefined {
  if (!isRecord(raw) || typeof raw.secret !== "string") return undefined;
  const where = raw.where;
  const hosts: unknown = isRecord(where) ? where.hosts : undefined;
  if (!Array.isArray(hosts) || !hosts.every((h) => typeof h === "string"))
    return undefined;
  const [one] = AgentKeys.listedKeys([
    { key: raw.secret, name, shape: raw.shape, hosts },
  ]);
  return one;
}

function entriesOf(answer: unknown): {
  entries: Entry[];
  remoteControl: boolean;
} {
  if (!isRecord(answer) || !Array.isArray(answer.secrets))
    throw new Error("/api/runner/secrets: an answer of no known form");
  const entries: Entry[] = [];
  for (const s of answer.secrets) {
    if (
      !isRecord(s) ||
      typeof s.name !== "string" ||
      typeof s.scope !== "string" ||
      (s.box !== null && typeof s.box !== "string")
    )
      continue;
    const held =
      s.standIn === null || s.standIn === undefined
        ? null
        : (heldOf(s.name, s.standIn) ?? "unreadable");
    if (held === "unreadable") continue;
    entries.push({
      name: s.name,
      scope: s.scope,
      level: typeof s.level === "string" ? s.level : "",
      box: s.box,
      standIn: held,
    });
  }
  // Absent or anything but false: on, so the two names are left out rather than kept.
  return { entries, remoteControl: answer.remoteControl !== false };
}

/** The secrets of the start, opened. */
async function forStart(
  githost: AgentGithost.Githost,
  of: AgentGithost.Of,
  opens: string | undefined,
): Promise<StartSecrets> {
  if (opens === undefined || opens.trim() === "") return NONE;
  let read: { entries: Entry[]; remoteControl: boolean };
  try {
    const response = await AgentGithost.callAs(
      githost,
      of,
      "POST",
      "/api/runner/secrets",
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("githost answered " + String(response.status));
    }
    read = entriesOf(await response.json());
  } catch (error) {
    console.error(
      "codespace-secrets: started without them, for agent " +
        String(of.agentId),
      error instanceof Error ? error.message : "",
    );
    return NONE;
  }
  const env: Record<string, string> = {};
  const left: string[] = [];
  const held: AgentKeys.HeldKey[] = [];
  let userOf: number | null = null;
  for (const e of read.entries) {
    if (
      e.standIn !== null &&
      SCOPE.test(e.scope) &&
      refused(e.name) === null &&
      !(read.remoteControl && NOT_UNDER_REMOTE_CONTROL.has(e.name))
    ) {
      held.push(e.standIn);
      // A machine holding a person's held-back secret holds a way to use it: it opens for that person alone.
      if (e.level === "user") userOf = Number(e.scope.slice(1));
      continue;
    }
    if (
      e.standIn !== null ||
      e.box === null ||
      !SCOPE.test(e.scope) ||
      refused(e.name) !== null ||
      (read.remoteControl && NOT_UNDER_REMOTE_CONTROL.has(e.name))
    ) {
      left.push(e.name);
      continue;
    }
    const value = await openBox(opens, boxContext(e.scope, e.name), e.box);
    if (value === undefined) {
      left.push(e.name);
      continue;
    }
    env[e.name] = value;
    // A box opens only for its own scope, so a user-level one that opened is that person's.
    if (e.level === "user") userOf = Number(e.scope.slice(1));
  }
  if (left.length > 0)
    console.log(
      "codespace-secrets: left out of agent " +
        String(of.agentId) +
        "'s start: " +
        left.join(" "),
    );
  const secretNames = Object.keys(env).sort();
  return secretNames.length === 0 && held.length === 0
    ? NONE
    : {
        env:
          secretNames.length === 0
            ? {}
            : { ...env, GITHOST_SECRET_ENV: secretNames.join(" ") },
        secretNames,
        userOf,
        held,
      };
}

/**
 * The secrets' env, less any name `taken` has (a saved key's stand-in, which keeps its name): the value never
 * goes in, nor its name in GITHOST_SECRET_ENV. A start with none left adds nothing.
 */
function besides(
  secrets: StartSecrets,
  taken: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const names = secrets.secretNames.filter((n) => !(n in taken));
  if (names.length === 0) return {};
  const env: Record<string, string> = {};
  for (const n of names) {
    const value = secrets.env[n];
    if (value !== undefined) env[n] = value;
  }
  return { ...env, GITHOST_SECRET_ENV: names.join(" ") };
}

export type { StartSecrets };
export { NOT_UNDER_REMOTE_CONTROL, besides, boxContext, forStart };
