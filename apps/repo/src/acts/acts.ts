// The acts aspect's types and what's read from an act: who did something here, whom they answered to,
// the role they had, and what their credential let them do. can() makes one for whoever it lets
// through (repo/can.ts), the write records it, and whatever it makes points at it, so every later
// question about whoever did it is asked of one row: whose side a review is on, whether a hook hears
// it, whether a run may have secrets, what queued work may still do. Pure.
import { isBuiltinBot } from "@githost/directory/read";
import type { Role } from "../repo/actions.ts";
import { isRole, rank } from "../repo/actions.ts";
import {
  heldScope,
  JOB_SCOPE,
  MODS_SCOPE,
  type HeldBy,
  type PathScope,
} from "../repo/path-gate.ts";
import type * as Repo from "../repo/repo.ts";

/** A row of `acts`. */
type ActId = number;

/** The act of nobody githost can name: no role, no scopes. Nothing it did is let do more. */
const NOBODY: ActId = 0;

/** What someone presented, as the seal says it; a CI job's token; or `none`. */
type ActCredentialKind =
  | "signed-in"
  | "token"
  | "session"
  | "browser"
  | "connector"
  /** A site administrator's restore from a backup: its id is the restore's run. */
  | "instance-restore"
  | "job"
  /** The repository's mods, within what register.ts declares. */
  | "mod"
  /** githost itself, for the account it names. */
  | "service"
  | "none";

/** One limit on the folders and files they could change, and whose it was. */
type ActPaths = Pick<PathScope, "source" | "paths">;

/**
 * What they presented, and everything that narrowed it then: the token's own limits, the agent's
 * grant's, the job's permissions, and the grants here.
 */
interface ActCredential {
  readonly kind: ActCredentialKind;
  /** The token's id, or the connected app's name. */
  readonly id: string | null;
  /**
   * Whether the token had limits of its own (a fine-grained token's), apart from its agent's grant's,
   * which are in what follows too. Absent: recorded before githost kept it.
   */
  readonly limited?: boolean;
  /** The permissions each of those left, by GitHub's names; null: none narrowed them. */
  readonly scopes: Readonly<Record<string, "read" | "write">> | null;
  /** The ref pattern lists a ref had to match, every one; []: any ref. */
  readonly refs: readonly (readonly string[])[];
  /** The path lists a change had to lie in, every one; []: any path. */
  readonly paths: readonly ActPaths[];
  /** The program a person did it through, their token's name then (Repo.Actor's via); absent for any other. */
  readonly via?: string | undefined;
  /** The app id that program is shown with (Repo.Actor's viaApp); with `via`. */
  readonly viaApp?: number | undefined;
}

/** Whose role an agent nobody gave one has: the agent above it that was given one. */
interface ActRoleFrom {
  readonly accountId: Repo.AccountId;
  readonly login: string;
}

interface ActDef {
  readonly accountId: Repo.AccountId | null;
  readonly ownerId: Repo.AccountId | null;
  readonly login: string | null;
  readonly chain: readonly Repo.AccountId[];
  readonly role: Role | null;
  /** Null: its own. */
  readonly roleFrom: ActRoleFrom | null;
  readonly credential: ActCredential;
  readonly session: string | null;
  /** The CI job that did it; null: no job did. */
  readonly job: { readonly runId: number; readonly jobId: number } | null;
  /** The register.ts hook that did it, by name. */
  readonly hook: string | null;
  readonly cause: ActId | null;
}

interface ActVal extends ActDef {
  readonly id: ActId;
}

/** An act and what set it off, for another repository to record: each one's `cause` is the next. */
type ActTold = readonly ActDef[];

const NO_CREDENTIAL: ActCredential = {
  kind: "none",
  id: null,
  scopes: {},
  refs: [],
  paths: [],
};

const nobody: ActDef = {
  accountId: null,
  ownerId: null,
  login: null,
  chain: [],
  role: null,
  roleFrom: null,
  credential: NO_CREDENTIAL,
  session: null,
  job: null,
  hook: null,
  cause: null,
};

/** Who did it, as a row's columns name them; a CI job is JOB_ID and the repository's mods
 * MODS_ID, which are no account. Null for nobody. */
const actorOf = (a: ActDef): Repo.Actor | null =>
  a.accountId === null
    ? null
    : { accountId: a.accountId, ownerId: a.ownerId, ...viaIn(a.credential) };

/** A credential's program, as an actor or a credential carries it: both fields, or neither. */
const viaIn = (c: {
  readonly via?: unknown;
  readonly viaApp?: unknown;
}): { via: string; viaApp: number } | Record<string, never> =>
  typeof c.via === "string" && c.via !== "" && isId(c.viaApp)
    ? { via: c.via, viaApp: c.viaApp }
    : {};

/** Whether a person or an agent did it; a CI job and a mod count as agents. */
const kindOf = (a: ActDef): "user" | "agent" =>
  a.ownerId !== null || (a.accountId !== null && isBuiltinBot(a.accountId))
    ? "agent"
    : "user";

/** The app a person's connection did it through, or null. */
const appOf = (a: ActDef): string | null =>
  a.credential.kind === "connector" ? a.credential.id : null;

/** Whether the credential let it do `permission: write`. */
const mayWrite = (a: ActDef, permission: string): boolean =>
  a.credential.scopes === null || a.credential.scopes[permission] === "write";

/**
 * What it was here, for whatever hears of what it did (events.ts Standing): a hook's, a writer's, a
 * writer's whose credential couldn't push, or a stranger's.
 */
function standingOf(
  a: ActDef,
  /** What it's about is someone else's: whoever did it, it's heard as a stranger's. */
  foreign = false,
): "mod" | "writer" | "limited" | "stranger" {
  if (a.hook !== null) return "mod";
  if (foreign || rank(a.role) < rank("write")) return "stranger";
  return mayWrite(a, "contents") ? "writer" : "limited";
}

const HELD: readonly HeldBy[] = ["workflows", "administration"];

/** The limits the credential put on the paths it could change, as a write checks them. */
function pathScopesOf(a: ActDef): PathScope[] {
  const { kind, paths, scopes } = a.credential;
  if (kind === "job") return [...paths, JOB_SCOPE];
  if (kind === "mod") return [...paths, MODS_SCOPE];
  const held = HELD.filter((p) => scopes !== null && scopes[p] !== "write").map(
    (p) => heldScope(p, "the credential this was set up with", "token"),
  );
  return [...paths, ...held];
}

/**
 * `a` held to `under`'s limits on paths and permissions as well as its own: what `a` did on top of
 * `under`'s work, which still carries it.
 */
function heldTo(a: ActDef, under: ActDef): ActDef {
  const { credential: c } = a;
  // A job's limit is its kind's (JOB_SCOPE): as permissions, the same paths are held.
  const below =
    under.credential.kind === "job"
      ? Object.fromEntries(
          Object.entries(under.credential.scopes ?? {}).filter(
            ([p]) => p !== "workflows" && p !== "administration",
          ),
        )
      : under.credential.scopes;
  return {
    ...a,
    credential: {
      ...c,
      scopes: bothScopes(c.scopes, below),
      // Each limit once, however many commits were made on top of one another.
      paths: [
        ...c.paths,
        ...under.credential.paths.filter(
          (p) =>
            !c.paths.some(
              (q) => JSON.stringify(q.paths) === JSON.stringify(p.paths),
            ),
        ),
      ],
    },
  };
}

/** The permissions both leave, each at the lower level; null: neither narrows them. */
function bothScopes(
  a: ActCredential["scopes"],
  b: ActCredential["scopes"],
): ActCredential["scopes"] {
  if (a === null || b === null) return a ?? b;
  const out: Record<string, "read" | "write"> = {};
  for (const [permission, level] of Object.entries(a)) {
    const other = b[permission];
    if (other !== undefined)
      out[permission] =
        level === "write" && other === "write" ? "write" : "read";
  }
  return out;
}

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isText = (v: unknown): v is string | null =>
  v === null || typeof v === "string";
const isList = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

const KINDS: ReadonlySet<unknown> = new Set<ActCredentialKind>([
  "signed-in",
  "token",
  "session",
  "browser",
  "connector",
  "instance-restore",
  "job",
  "mod",
  "service",
  "none",
]);
const isKind = (v: unknown): v is ActCredentialKind => KINDS.has(v);

const isLevel = (v: unknown): v is "read" | "write" =>
  v === "read" || v === "write";

function credentialOf(v: unknown): ActCredential | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const { kind, id, limited, scopes, refs, paths } = v as Record<
    string,
    unknown
  >;
  if (!isKind(kind) || !isText(id)) return undefined;
  const limits: [string, "read" | "write"][] = [];
  if (scopes !== null) {
    if (typeof scopes !== "object") return undefined;
    for (const [name, level] of Object.entries(scopes)) {
      if (!isLevel(level)) return undefined;
      limits.push([name, level]);
    }
  }
  if (!Array.isArray(refs) || !refs.every(isList)) return undefined;
  if (!Array.isArray(paths)) return undefined;
  const folders: ActPaths[] = [];
  for (const p of paths as readonly unknown[]) {
    const source: unknown = Reflect.get(Object(p), "source");
    const patterns: unknown = Reflect.get(Object(p), "paths");
    if (typeof source !== "string" || !isList(patterns)) return undefined;
    folders.push({ source, paths: patterns });
  }
  return {
    kind,
    id,
    ...(typeof limited === "boolean" ? { limited } : {}),
    scopes: scopes === null ? null : Object.fromEntries(limits),
    refs,
    paths: folders,
    ...viaIn(v),
  };
}

/** The longest chain an act keeps: a seal's (claims.ts). */
const MAX_CHAIN = 8;

/** An act another repository sent, or undefined when it isn't one. Its run and its cause stay there. */
function parse(v: unknown): ActDef | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  const { accountId, ownerId, login, chain, role, roleFrom, session, hook } = o;
  const credential = credentialOf(o["credential"]);
  if (
    credential === undefined ||
    !(
      accountId === null ||
      isId(accountId) ||
      (typeof accountId === "number" && isBuiltinBot(accountId))
    ) ||
    !(ownerId === null || isId(ownerId)) ||
    !isText(login) ||
    !Array.isArray(chain) ||
    chain.length > MAX_CHAIN ||
    !chain.every(isId) ||
    !(role === null || isRole(role)) ||
    !isText(session) ||
    !isText(hook)
  )
    return undefined;
  const from: unknown = Reflect.get(Object(roleFrom), "accountId");
  const fromLogin: unknown = Reflect.get(Object(roleFrom), "login");
  return {
    accountId,
    ownerId,
    login,
    chain,
    role,
    roleFrom:
      isId(from) && typeof fromLogin === "string"
        ? { accountId: from, login: fromLogin }
        : null,
    credential,
    session,
    job: null,
    hook,
    cause: null,
  };
}

/** An act this repository made and is sent back (a push's, between its start and its commit), whole. */
function parseWhole(v: unknown): ActDef | undefined {
  const act = parse(v);
  if (act === undefined) return undefined;
  const { job, cause } = v as Record<string, unknown>;
  const runId: unknown = Reflect.get(Object(job), "runId");
  const jobId: unknown = Reflect.get(Object(job), "jobId");
  return {
    ...act,
    job: isId(runId) && isId(jobId) ? { runId, jobId } : null,
    cause: isId(cause) ? cause : null,
  };
}

/** An act and what set it off, as another repository sent them; undefined when they aren't. */
function parseTold(v: unknown): ActTold | undefined {
  if (!Array.isArray(v)) return undefined;
  const acts = v.map(parse);
  return acts.every((a) => a !== undefined) ? acts : undefined;
}

export type {
  ActCredential as Credential,
  ActCredentialKind as CredentialKind,
  ActDef as Def,
  ActId as Id,
  ActPaths as Paths,
  ActRoleFrom as RoleFrom,
  ActTold as Told,
  ActVal as Val,
};
export {
  actorOf,
  appOf,
  heldTo,
  kindOf,
  MAX_CHAIN,
  mayWrite,
  nobody,
  NOBODY,
  parse,
  parseTold,
  parseWhole,
  pathScopesOf,
  standingOf,
  viaIn,
};
