// The codespace secrets an agent's container starts with (program projects/keys/notebooks/codespace-secrets.md):
// asked of api's POST /api/runner/secrets as the container's runner (agent-githost.ts callAs: the engine's
// claim for this container alone), opened here with KEYS_PRIVATE_KEYS, and put in the start's environment.
//
// - Each value goes in env under its name, and the name in GITHOST_SECRET_ENV (space-separated, as
//   GITHOST_PASS_ENV), never in GITHOST_PASS_ENV: githostd gives these to processes only and never writes them
//   to a settings file (runner-cloud). Nothing else of a value leaves this module, and no log names one: names only.
// - A secret with "where it may go" comes as a stand-in to be: no box. cs-1 leaves it out altogether, failing
//   closed: neither a value nor a stand-in. TODO(cs-1b): its stand-in in env, and its hosts on the key door.
// - Under Remote Control, ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN are left out (Remote Control won't start
//   with either set), as auth's answer says it's on.
// - A name programs read for something else (lib's key-names.ts) is left out, as a saved key's is.
// - A box that doesn't open, or one for no scope, is left out and named in the log. A list that can't be had
//   starts the container without secrets: its programs then fail as they would without them, and nothing leaks.
//
// Subrequests: one, at a start.
import { refusedName } from "@githost/lib/key-names";
import { openBox } from "@githost/lib/sealed-box";
import * as AgentGithost from "./agent-githost.ts";
import * as AgentKeys from "./agent-keys.ts";

/** The names that take Remote Control's place in Claude Code, so a container under it never has them. */
const NOT_UNDER_REMOTE_CONTROL: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
]);

/**
 * The standard names a person sets for their tools' Claude credentials (keys-lead, codespace-secrets.md: plain
 * GitHub, real values): allowed past lib's refusal of every CLAUDE… and ANTHROPIC… name, exactly these and no
 * other, so ANTHROPIC_BASE_URL and the like still can't point the agent's calls elsewhere. githostd keeps them
 * out of Claude Code's own process and gives them to the agent's commands only (runner-cloud).
 */
const STANDARD_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
]);

/** A variable's name as GitHub takes a secret's: letters, digits and `_`, not starting with a digit. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Why a secret's name can't be a variable in the container, or null when it can. The third layer, after the
 * store's PUT and githostd (rev-auth): a name of no variable's shape; githost's own (GITHOST_…, GITHOSTD_…, and
 * whatever agentStart sets, which is all GITHOST_…); CLAUDE_ENV_FILE, where githostd puts the agent's commands'
 * variables; a variable the key door sets for trust (agent-keys.ts TRUST_ENV), whether or not this start has
 * keys; and lib's list of what programs read for something else, but for the three standard Claude names.
 * A saved key's stand-in keeps its name too (besides, below).
 */
function refused(name: string): string | null {
  if (!NAME.test(name)) return "not a variable's name";
  if (name.startsWith("GITHOST_") || name.startsWith("GITHOSTD_"))
    return "githost's own";
  if (name === "CLAUDE_ENV_FILE") return "githostd's own";
  if (name in AgentKeys.TRUST_ENV) return "the key door's own";
  return STANDARD_NAMES.has(name) ? null : refusedName(name);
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
}

const NONE: StartSecrets = { env: {}, secretNames: [], userOf: null };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One entry of the answer, read with care: anything else is left out. */
interface Entry {
  readonly name: string;
  readonly scope: string;
  readonly level: string;
  readonly box: string | null;
  readonly standIn: boolean;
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
    entries.push({
      name: s.name,
      scope: s.scope,
      level: typeof s.level === "string" ? s.level : "",
      box: s.box,
      standIn: s.standIn !== null && s.standIn !== undefined,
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
  let userOf: number | null = null;
  for (const e of read.entries) {
    if (
      e.standIn ||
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
  return secretNames.length === 0
    ? NONE
    : {
        env: { ...env, GITHOST_SECRET_ENV: secretNames.join(" ") },
        secretNames,
        userOf,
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
export {
  NOT_UNDER_REMOTE_CONTROL,
  STANDARD_NAMES,
  besides,
  boxContext,
  forStart,
};
