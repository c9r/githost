// The one name rule for secrets, at every level and in every store (MECHANISMS.md §9, "One rule set, at every
// level"; program projects/keys/notebooks/codespace-secrets.md, "One name rule, in one place"). Actions and
// Codespaces secrets, user, organization, repository and environment, the engine as a machine starts, and the
// pages: each asks here and nowhere else.
//
// - GitHub's: letters, digits and underscores; not a digit first; not GITHUB_; at most 255; kept upper case.
// - A Codespaces secret becomes a variable in an agent's machine, so a name githost or a program reads for
//   something else is refused too (githost's own, CLAUDE_ENV_FILE, and key-names.ts's list), but for the
//   standard names a person's tools read their Claude credential from. An Actions secret is only ever named
//   in a workflow, as on GitHub, so it takes GitHub's rule alone.
// - The subscription rule, said once: CLAUDE_CODE_OAUTH_TOKEN and REMOTE_CONTROL_CREDENTIALS_JSON are a Claude
//   subscriber's credentials, which only an instance's site administrators keep (Anthropic's terms), only at
//   an account, the second only at a person's own. Who the caller is stays the caller's to decide (auth).
// - The model login (access.md §5): ANTHROPIC_API_KEY and CLAUDE_CODE_OAUTH_TOKEN, used by all of a person's
//   own agents, held back to Anthropic's API, unless the person says otherwise.
//
// Every refusal is a line a person reads, and never repeats a value.
import { refusedName } from "./key-names.ts";
import type * as KeyPlace from "./key-place.ts";
import { knownKeyFor } from "./known-keys.ts";

/** GitHub's longest secret name. */
const MAX_SECRET_NAME = 255;

/** Which of GitHub's secrets: Actions' are named in workflows; Codespaces' become a machine's variables. */
type SecretApp = "actions" | "codespaces";

/** GitHub's levels. `user` is a person's own account; an organization's is `organization`. */
type SecretLevel = "user" | "organization" | "repository" | "environment";

/**
 * The names a person's tools read a Claude credential from (Anthropic's), allowed past key-names.ts's refusal
 * of every CLAUDE… and ANTHROPIC… name: exactly these, so ANTHROPIC_BASE_URL and the like still can't point an
 * agent's calls elsewhere.
 */
const STANDARD_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
]);

/** The model login: used by all of a person's own agents, held back, by default (access.md §5). */
const MODEL_LOGIN_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
]);

/** Where the model login is sent when it's held back by default: Anthropic's API. */
const MODEL_LOGIN_HOSTS: readonly string[] = ["api.anthropic.com"];

/** The login a person's Remote Control sessions hold (`.credentials.json`'s text). githost's own name. */
const LOGIN_NAME = "REMOTE_CONTROL_CREDENTIALS_JSON";

/** A Claude subscriber's credentials: only a site administrator keeps them. */
const SUBSCRIPTION_NAMES: ReadonlySet<string> = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  LOGIN_NAME,
]);

const GITHUB_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * A name as GitHub takes it, upper-cased; or why not. `what` names it in the refusal: an Actions variable's
 * name takes GitHub's same rule.
 */
function secretName(
  raw: unknown,
  what: "secret" | "variable" = "secret",
): { readonly name: string } | { readonly refused: string } {
  if (typeof raw !== "string" || raw === "")
    return { refused: what + " name is required" };
  const name = raw.toUpperCase();
  if (!GITHUB_NAME.test(name) || name.length > MAX_SECRET_NAME)
    return {
      refused:
        what +
        " names are letters, digits and underscores, not starting with a digit, at most 255",
    };
  if (name.startsWith("GITHUB_"))
    return { refused: what + " names must not start with GITHUB_" };
  return { name };
}

/**
 * Why `name` (upper case, past secretName) can't be a variable in an agent's machine, or null when it can:
 * githost's own (GITHOST_…, GITHOSTD_…), CLAUDE_ENV_FILE (where githostd puts the agent's commands'
 * variables), and what programs read for something else (key-names.ts), but for STANDARD_NAMES.
 */
function refusedInMachine(name: string): string | null {
  if (name.startsWith("GITHOST_") || name.startsWith("GITHOSTD_"))
    return "secret names must not start with GITHOST_ or GITHOSTD_: githost sets those in a machine itself";
  if (name === "CLAUDE_ENV_FILE")
    return "CLAUDE_ENV_FILE is githost's own in a machine";
  if (STANDARD_NAMES.has(name)) return null;
  return refusedName(name);
}

/** What the subscription rule asks of whoever sets `name`. */
interface NameNeeds {
  /** Only an instance's site administrator may set it. */
  readonly siteAdmin: boolean;
}

/**
 * Whether `name` may be kept at `level` of `app`, and what it needs of the setter; or why not. The one check
 * every store's PUT makes, after secretName.
 */
function nameAt(
  name: string,
  app: SecretApp,
  level: SecretLevel,
): NameNeeds | { readonly refused: string } {
  if (app === "codespaces") {
    const refused = refusedInMachine(name);
    if (refused !== null) return { refused };
  }
  if (!SUBSCRIPTION_NAMES.has(name)) return { siteAdmin: false };
  if (app !== "codespaces")
    return {
      refused:
        name +
        " holds a Claude subscription's credentials, kept only as a Codespaces secret at an account",
    };
  if (level !== "user" && level !== "organization")
    return {
      refused:
        name +
        " holds a Claude subscriber's credentials: set it at an account (/user/codespaces/secrets), not a repository",
    };
  if (name === LOGIN_NAME && level !== "user")
    return {
      refused:
        LOGIN_NAME +
        " is a person's own claude.ai sign-in: set it at your own account (/user/codespaces/secrets)",
    };
  return { siteAdmin: true };
}

/** Where each of the model login's names goes in a request to Anthropic's API: its own header, as Anthropic reads it. */
const MODEL_LOGIN_HEADERS: Readonly<
  Record<string, readonly KeyPlace.Header[]>
> = {
  ANTHROPIC_API_KEY: [{ header: "x-api-key", how: "bare" }],
  CLAUDE_CODE_OAUTH_TOKEN: [{ header: "authorization", how: "bearer" }],
};

/**
 * How a new Codespaces secret starts (access.md §5). At every level the model login is held back to Anthropic's
 * API, so agents use it and never see it. A person's own says which of their agents use it: the model login all of
 * them, anything else none until they choose. Whoever sets it may say otherwise in the same PUT. The Remote
 * Control login isn't chosen here at all (LOGIN_NAME).
 */
function newSecretDefaults(
  name: string,
  personal: boolean,
): {
  readonly agents: "all" | "selected";
  readonly place: KeyPlace.Place | null;
} {
  const headers = MODEL_LOGIN_HEADERS[name];
  return MODEL_LOGIN_NAMES.has(name) && headers !== undefined
    ? {
        agents: "all",
        place: {
          hosts: [...MODEL_LOGIN_HOSTS],
          headers,
          // Model calls only (known-keys.ts's Anthropic entry): never a call that makes or shows a key.
          calls: knownKeyFor("api.anthropic.com")?.where.calls ?? null,
        },
      }
    : {
        agents: !personal || name === LOGIN_NAME ? "all" : "selected",
        place: null,
      };
}

/**
 * The headers a held-back secret goes in when its setter names only hosts: the model login's own, else
 * `authorization` as a bearer token, which most APIs read.
 */
const heldBackHeaders = (name: string): readonly KeyPlace.Header[] =>
  MODEL_LOGIN_HEADERS[name] ?? [{ header: "authorization", how: "bearer" }];

/** The refusal a caller sends when the subscription rule wants a site administrator it isn't. */
const siteAdminOnly = (name: string): string =>
  name +
  " holds a Claude subscription's credentials, which only this githost's site administrators may keep (Anthropic's terms). An API key goes in ANTHROPIC_API_KEY.";

/** Why an agent can't use a secret its person keeps: a start's refusal and a model call's, in the page's words. */
const notForAgent = (name: string): string =>
  name +
  " isn't for this agent. Its person can choose it under “Which of your agents”, on that secret in Settings › Codespaces";

export type { NameNeeds, SecretApp, SecretLevel };
export {
  LOGIN_NAME,
  MAX_SECRET_NAME,
  MODEL_LOGIN_HOSTS,
  MODEL_LOGIN_NAMES,
  STANDARD_NAMES,
  SUBSCRIPTION_NAMES,
  heldBackHeaders,
  nameAt,
  newSecretDefaults,
  notForAgent,
  refusedInMachine,
  secretName,
  siteAdminOnly,
};
