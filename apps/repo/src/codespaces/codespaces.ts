// The codespaces aspect's types: GitHub's Codespaces secrets, kept in the keys object of their level
// (program projects/keys/notebooks/codespace-secrets.md, "The design"). One store at every level: a
// repository's in `r<repoId>`, a user's or an organization's in `a<accountId>`.
//
// A value goes in and never comes out of any API: it's kept as a box sealed to the engine's keys ring, and
// only the engine opens it, as an agent's container starts. `place` ("where it may go") is githost's one
// addition: with one, the value never goes in the environment, only through the key door toward its hosts.
import type * as KeyPlace from "@githost/lib/key-place";
import * as SecretNames from "@githost/lib/secret-names";

/** Most secrets one level keeps (GitHub's 100). */
const MAX_SECRETS = 100;
/** Most bytes of one value (GitHub's 48 KB). */
const MAX_SECRET_BYTES = 48 * 1024;
/** Most repositories one account-level secret is selected for. */
const MAX_SELECTED = 1000;

/**
 * The login a person's Remote Control sessions hold (`.credentials.json`'s text): a user secret handed only to
 * its lease's holder through the container door, never in a start's answer or an environment. lib's name.
 */
const LOGIN_NAME = SecretNames.LOGIN_NAME;

/** A level's object, by GitHub's word for it: whose secrets they are. */
type Scope =
  | { readonly kind: "repository"; readonly repoId: number }
  | { readonly kind: "account"; readonly accountId: number };

/** The keys object a scope's secrets are in, which is also what their boxes are bound to. */
const scopeName = (scope: Scope): string =>
  scope.kind === "repository"
    ? "r" + String(scope.repoId)
    : "a" + String(scope.accountId);

/** The scope a keys object's name says, or undefined for a name of neither form. */
function scopeOf(name: string): Scope | undefined {
  const m = /^([ra])([1-9]\d*)$/.exec(name);
  const id = Number(m?.[2]);
  if (m === null || !Number.isSafeInteger(id)) return undefined;
  return m[1] === "r"
    ? { kind: "repository", repoId: id }
    : { kind: "account", accountId: id };
}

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
 * `place` absent: kept as it was; null: cleared. `selected` absent: kept; at an account level, giving it
 * sets `visibility` to "selected" unless `visibility` says otherwise.
 */
interface PutBody {
  readonly value?: ValueIn;
  readonly visibility?: Visibility;
  readonly selected?: readonly number[];
  readonly place?: KeyPlace.Place | null;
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
}

/** One secret as a start gets it: its box, or (with a place) no value at all. */
interface StartSecret {
  readonly name: string;
  readonly box: string | null;
  readonly place: KeyPlace.Place | null;
  readonly updatedAt: number;
}

interface StartAnswer {
  readonly secrets: readonly StartSecret[];
}

export type {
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
  LOGIN_NAME,
  MAX_SECRETS,
  MAX_SECRET_BYTES,
  MAX_SELECTED,
  boxContext,
  scopeName,
  scopeOf,
};
