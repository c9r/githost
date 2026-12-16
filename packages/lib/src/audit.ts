// The audit log's types: who changed who may do what, through what, and the whole of it before and
// after (program projects/platform/notebooks/audit-log.md; product-head's who-gave-access.md).
//
// Each object that holds access keeps a log of its own (audit-sql.ts), because an entry is written
// in the transaction of the change or the change doesn't happen, and no transaction spans two
// objects. An entry is JSON text and is never changed. It holds ids, and what the access is, with
// its limits as they were given (branches, folders, a key's hosts). A name goes in audit_names, and
// free text (what something is for) and secrets go nowhere.
import type { OpenedClaims } from "./claims.ts";

/** Who acted, as their seal has it. `account`: known by id alone (a service acting for someone). */
interface AuditBy {
  readonly kind: "user" | "agent" | "connector" | "account";
  readonly id: number;
  /** An agent's owner, and its chain as it was then, creator first. */
  readonly owner: number | null;
  readonly chain: readonly number[];
}

/** The credential: a token by its id, never its value, and an agent's session. */
interface AuditThrough {
  readonly kind: "signed-in" | "token" | "session" | "connector";
  readonly id: string | null;
  readonly session: string | null;
}

type AuditWhy =
  /** It stood when recording began. */
  | "already-there"
  /** A site administrator's restore from a backup. */
  | "restored"
  /** An organization's first owner, with the organization. */
  | "organization-made"
  /** A repository's makers, with the repository. */
  | "repository-made"
  | "repository-purged"
  | "repository-transferred"
  | "key-deleted"
  /** An agent whose maker was shut out, and is gone. */
  | "maker-shut-out"
  /** A retired agent, leaving an organization's members. */
  | "agent-retired"
  | "revoked-above";

/**
 * What an act followed from, when nobody did it directly: the act, where it's known, and a short
 * fixed word.
 */
interface AuditFrom {
  readonly act: string | null;
  readonly why: AuditWhy;
}

/** One press, whatever it changed: what every entry it makes begins with. */
interface AuditAct {
  readonly v: 1;
  /** Its id, which travels with the work it causes in other objects. */
  readonly act: string;
  readonly at: number;
  /** Null: nobody (a date passed, a repository's purge). */
  readonly by: AuditBy | null;
  /** They acted as a site administrator. */
  readonly admin: boolean;
  readonly through: AuditThrough | null;
  readonly from: AuditFrom | null;
}

type AuditWhat =
  | "role"
  | "shut-out"
  | "member"
  | "base-role"
  | "team"
  | "team-member"
  | "invitation"
  | "grant"
  | "token"
  /** The key itself: saved, pasted again (its version), where it may go, deleted. */
  | "key"
  /** Who may use a key. */
  | "key-use"
  | "computer-use"
  | "rule"
  | "webhook"
  | "visibility"
  | "owner";

/** Whose access it is. `everyone` in the organization `id`. */
interface AuditWho {
  readonly kind: "account" | "team" | "everyone";
  readonly id: number | string;
}

/** What the access is to. */
interface AuditOn {
  readonly kind: "repository" | "organization" | "team" | "key" | "computer";
  readonly id: number | string;
}

/** The whole of what stood, not the part that moved. Never a secret, a name or free text. */
type AuditState = Readonly<Record<string, unknown>>;

interface AuditDef {
  readonly what: AuditWhat;
  readonly who: AuditWho | null;
  readonly on: AuditOn;
  /** Null: it was given. */
  readonly before: AuditState | null;
  /** Null: it was taken away. */
  readonly after: AuditState | null;
}

/** An entry as stored. */
type AuditEntry = AuditAct & AuditDef;

/** What a name in audit_names names. */
type AuditNamed = "account" | "repository" | "team" | "token" | "key";

/** What the claims say about who acts, and their login now (for audit_names). */
interface AuditActor {
  readonly by: AuditBy | null;
  readonly through: AuditThrough | null;
  readonly login: string | null;
}

const NOBODY: AuditActor = { by: null, through: null, login: null };

/** Who `opened` says is acting: a principal's seal, one nested in a service's claim, or a bare id. */
function actorOf(opened: OpenedClaims | undefined): AuditActor {
  const outer = opened?.claims;
  if (outer?.kind === "service" && outer.acting.kind === "for")
    return {
      ...NOBODY,
      by: { kind: "account", id: outer.acting.id, owner: null, chain: [] },
    };
  const c =
    outer?.kind === "service" && outer.acting.kind === "on"
      ? outer.acting.claims
      : outer;
  if (
    c === undefined ||
    (c.kind !== "user" && c.kind !== "agent" && c.kind !== "connector")
  )
    return NOBODY;
  return {
    by: { kind: c.kind, id: c.id, owner: c.owner, chain: c.chain },
    through: {
      kind: c.credential.kind,
      id: c.credential.kind === "token" ? c.credential.id : null,
      session: c.session,
    },
    login: c.login,
  };
}

export type {
  AuditBy as By,
  AuditThrough as Through,
  AuditFrom as From,
  AuditWhy as Why,
  AuditAct as Act,
  AuditWhat as What,
  AuditWho as Who,
  AuditOn as On,
  AuditState as State,
  AuditDef as Def,
  AuditEntry as Entry,
  AuditNamed as Named,
  AuditActor as Actor,
};
export { NOBODY, actorOf };
