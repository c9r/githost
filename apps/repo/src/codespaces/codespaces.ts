// The codespaces aspect's types: GitHub's Codespaces secrets, kept in the keys object of their level
// (program projects/keys/notebooks/codespace-secrets.md, "The design"). One store at every level: a
// repository's in `r<repoId>`, a user's or an organization's in `a<accountId>`.
//
// A value goes in and never comes out of any API: it's kept as a box sealed to the engine's keys ring, and
// only the engine opens it, as an agent's container starts. `place` ("where it may go") is githost's one
// addition: with one, the value never goes in the environment, only through the key door toward its hosts.
import type * as KeyPlace from "@githost/lib/key-place";
import type * as KnownKeys from "@githost/lib/known-keys";
import { UNKNOWN_SHAPE } from "@githost/lib/known-keys";
import * as SecretNames from "@githost/lib/secret-names";

/** Most secrets one level keeps (GitHub's 100). */
const MAX_SECRETS = 100;
/** Most bytes of one value (GitHub's 48 KB). */
const MAX_SECRET_BYTES = 48 * 1024;
/** Secrets a page of an export or a restore: with the largest values, about 2.6 MB, under an export's 4 MB page. */
const EXPORT_PAGE = 40;
/** Most repositories one account-level secret is selected for. */
const MAX_SELECTED = 1000;
/** Most agents one person's secret is selected for: as many as repositories. */
const MAX_SELECTED_AGENTS = 1000;

/**
 * A person's own secret: all the agents they answer for, or those selected (access.md §5). An organization's
 * and a repository's are always "all": their agents follow repository roles.
 */
type Agents = "all" | "selected";

/** What a held-back secret's stand-in looks like: never anything of the value but its kind's prefix and length. */
type StandInShape = KnownKeys.Shape;

/**
 * The login a person's Remote Control sessions hold (`.credentials.json`'s text): a user secret handed only to
 * its lease's holder through the container door, never in a start's answer or an environment. lib's name.
 */
const LOGIN_NAME = SecretNames.LOGIN_NAME;

/**
 * A level's object, by GitHub's word for it: whose secrets they are. `actions`: an organization's Actions
 * secrets (GitHub's /orgs/:org/actions/secrets), kept by the same rules in an object of their own (`o<id>`),
 * their values sealed under DATA_KEYS so the repository's CI can open them for a job, where a Codespaces
 * secret's opens only in the engine.
 */
type Scope =
  | { readonly kind: "repository"; readonly repoId: number }
  | {
      readonly kind: "account";
      readonly accountId: number;
      readonly actions?: true;
    };

/**
 * The keys object a scope's secrets are in, which is also what their boxes are bound to. A repository's purge
 * empties its r<id>. Nothing deletes an account yet; whatever comes to must empty both its a<id> and its o<id>.
 */
const scopeName = (scope: Scope): string =>
  scope.kind === "repository"
    ? "r" + String(scope.repoId)
    : (scope.actions === true ? "o" : "a") + String(scope.accountId);

/** The scope a keys object's name says, or undefined for a name of none of these forms. */
function scopeOf(name: string): Scope | undefined {
  const m = /^([rao])([1-9]\d*)$/.exec(name);
  const id = Number(m?.[2]);
  if (m === null || !Number.isSafeInteger(id)) return undefined;
  return m[1] === "r"
    ? { kind: "repository", repoId: id }
    : m[1] === "o"
      ? { kind: "account", accountId: id, actions: true }
      : { kind: "account", accountId: id };
}

/** DATA_KEYS' use for an organization's Actions secret's value, bound to the organization's id. */
const ACTIONS_USE = "githost org actions secret v1";

/** What a value's box is sealed for: its level, its id and its name, so it opens nowhere else. */
const boxContext = (scope: Scope, name: string): string =>
  "codespace-secret " + scopeName(scope) + " " + name;

/** GitHub's: every repository, the private ones, or those selected. A repository's own is always "all". */
type Visibility = "all" | "private" | "selected";

interface SecretVal {
  readonly name: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly updatedBy: number;
  /** Up by one each time someone sets the value; a holder's write-back keeps it. */
  readonly version: number;
  readonly visibility: Visibility;
  /** Where it may go; null: GitHub's own behavior, its value in the environment. */
  readonly place: KeyPlace.Place | null;
  /** How many repositories are selected for it (0 at a repository, which selects none). */
  readonly selectedCount: number;
  /** Which of its person's agents use it; "all" but at a person's own account. */
  readonly agents: Agents;
  /** How many agents are selected for it. */
  readonly selectedAgentsCount: number;
}

interface Secrets {
  readonly totalCount: number;
  readonly secrets: readonly SecretVal[];
}

/** GitHub's `public-key`. */
interface PublicKey {
  readonly keyId: string;
  readonly key: string;
}

/** How a PUT's value came: in clear over HTTPS, or sealed to the level's public key as `gh` sends it. */
type ValueIn =
  | { readonly value: string }
  | { readonly encrypted: string; readonly keyId: string };

/**
 * PUT /codespaces/secrets/:name. `value` absent: only the rest changes (404 when the secret doesn't exist).
 * `place` absent: kept as it was, or a new one's default (lib's newSecretDefaults); null: cleared. `selected` absent: kept; at an account level, giving it
 * sets `visibility` to "selected" unless `visibility` says otherwise.
 */
interface PutBody {
  readonly value?: ValueIn;
  readonly visibility?: Visibility;
  readonly selected?: readonly number[];
  readonly place?: KeyPlace.Place | null;
  /** A person's own secret only (422 elsewhere): absent, kept; a new one's default is lib's (newSecretDefaults). */
  readonly agents?: Agents;
  /** A person's own secret only: exactly these agents selected; giving it sets `agents` to "selected" unless it says otherwise. */
  readonly selectedAgents?: readonly number[];
  /** Who sets it: the account the deciding claim acted for. */
  readonly by: number;
}

interface PutAnswer {
  readonly created: boolean;
  readonly secret: SecretVal;
}

/** Which repositories an account-level secret is selected for. */
interface Selected {
  readonly totalCount: number;
  readonly repoIds: readonly number[];
}

/** POST /codespaces/start: what applies to a start working in `repoId` (null: no repository). */
interface StartQuery {
  readonly repoId: number | null;
  /** Whether that repository is private, for an organization's "private" secrets. */
  readonly private: boolean;
  /** The agent starting, for a person's secrets selected by agent; null (or absent): only those for "all". */
  readonly agentId?: number | null;
}

/** POST /codespaces/use: may this start use this held-back secret now (the key door, per request). */
interface UseQuery extends StartQuery {
  readonly name: string;
}

/** Its box and where it may go, while it still applies and is still held back; else why not. */
type UseAnswer =
  | {
      readonly may: true;
      readonly box: string;
      readonly place: KeyPlace.Place;
      /** The level the box was sealed for, when a restore brought it from another (StartSecret's). */
      readonly sealedAs?: string;
    }
  | { readonly may: false; readonly message: string };

/** One of a person's secrets as an agent uses it: its name, and where it's held back to. */
interface AgentSecret {
  readonly name: string;
  readonly place: KeyPlace.Place | null;
}

/** GET /codespaces/agents/:agentId: the secrets at this level the agent uses. */
interface AgentSecrets {
  readonly secrets: readonly AgentSecret[];
}

/** Which agents a person's secret is selected for. */
interface SelectedAgents {
  readonly totalCount: number;
  readonly agentIds: readonly number[];
}

/** One secret as a start gets it: its box, or (with a place) no value at all. */
interface StartSecret {
  readonly name: string;
  readonly box: string | null;
  readonly place: KeyPlace.Place | null;
  /** With a place: what its stand-in looks like. */
  readonly shape: StandInShape | null;
  readonly updatedAt: number;
  /** The level its box was sealed for (scopeName), when a restore brought it from another; else this one. */
  readonly sealedAs?: string;
}

/** A repository's secret as its export carries it, its box still sealed. `Who`: an account's id, or its login. */
interface ExportedSecret<Who> {
  readonly name: string;
  readonly box: string;
  readonly version: number;
  readonly place: KeyPlace.Place | null;
  readonly shape: StandInShape | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly updatedBy: Who;
  /** The level its box was sealed for (scopeName), when a restore brought it from another; null: the exported one. */
  readonly sealedAs: string | null;
}

/** GET /codespaces/export: a page, and where the next starts; null after the last. */
interface ExportedSecrets<Who> {
  readonly rows: readonly ExportedSecret<Who>[];
  readonly next: string | null;
}

/** POST /codespaces/restore: secrets of the export of repository `source`, which the restore's manifest names. */
interface RestoreSecretsBody {
  readonly source: number;
  readonly secrets: readonly ExportedSecret<number>[];
}

interface RestoredSecrets {
  readonly restored: number;
}

interface StartAnswer {
  readonly secrets: readonly StartSecret[];
}

export type {
  ExportedSecret,
  ExportedSecrets,
  RestoreSecretsBody,
  RestoredSecrets,
  AgentSecret,
  AgentSecrets,
  Agents,
  SelectedAgents,
  StandInShape,
  UseAnswer,
  UseQuery,
  PublicKey,
  PutAnswer,
  PutBody,
  Scope,
  SecretVal,
  Secrets,
  Selected,
  StartAnswer,
  StartQuery,
  StartSecret,
  ValueIn,
  Visibility,
};
export {
  EXPORT_PAGE,
  ACTIONS_USE,
  LOGIN_NAME,
  MAX_SECRETS,
  MAX_SECRET_BYTES,
  MAX_SELECTED,
  MAX_SELECTED_AGENTS,
  UNKNOWN_SHAPE,
  boxContext,
  scopeName,
  scopeOf,
};
