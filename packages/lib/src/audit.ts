// The audit log's types: who changed who may do what, through what, and the whole of it before and
// after (program projects/platform/notebooks/audit-log.md; product-head's who-gave-access.md).
//
// Each object that holds access keeps a log of its own (audit-sql.ts), because an entry is written
// in the transaction of the change or the change doesn't happen, and no transaction spans two
// objects. An entry is JSON text and is never changed. It holds ids, and what the access is, with
// its limits as they were given (branches, folders, a key's hosts). A name goes in audit_names, and
// free text (what something is for) and secrets go nowhere.
import type { AuditedCause } from "./causes.ts";
import type { Claims, OpenedClaims } from "./claims.ts";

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
  readonly kind: "signed-in" | "token" | "session" | "browser" | "connector";
  readonly id: string | null;
  readonly session: string | null;
}

/**
 * Why an authority change happened when nobody made it directly: the audited rows of the causes table
 * (causes.ts), by the same names, and the audit log's own. An entry keeps the word it was written
 * with: ones before the table have `agent-retired` and `budget-spent`, which readers still know.
 */
type AuditWhy =
  | AuditedCause
  /** It stood when recording began. */
  | "already-there"
  /** A site administrator's restore from a backup. */
  | "restored"
  /** An organization's first owner, with the organization. */
  | "organization-made"
  /** A repository's makers, with the repository. */
  | "repository-made"
  /** What a repository's making gave the agents above its maker, taken back (reach 0019). */
  | "chain-roles-removed"
  /** Roles an agent held through its grant or its maker, written as its own rows (reach 0022). */
  | "access-set"
  /**
   * A repository withdrawn from an agent above (MECHANISMS.md §2's cascade), or lowered there; `act`
   * is the withdrawal's.
   */
  | "withdrawn-above"
  /** What an agent another agent made was given of its maker's roles, at its making (MECHANISMS.md §2). */
  | "made-by-agent"
  /** The rows an organization's agent's grant names, as it was made or its grant replaced. */
  | "granted"
  | "repository-purged"
  | "repository-transferred"
  /** A deleted repository's window ended; `act` is the deletion's. */
  | "window-ended"
  /** A wiki following the repository it belongs to, whose own log says who changed it. */
  | "with-repository"
  | "key-deleted"
  /** An agent whose maker was shut out, and is gone. */
  | "maker-shut-out"
  /** A token whose maker left the organization that owns the agent it was made for. */
  | "maker-left"
  /** A retired agent, leaving an organization's members, or a Project's collaborators. */
  | "agent-retired"
  /** A revoked or retired agent's role on the repositories it made, taken back. */
  | "agent-ended"
  | "revoked-above"
  /** An agent's reports passed up to its creator, because it was stopped; `act` is the stop's. */
  | "supervisor-stopped"
  /** An agent handed by its creator to another of that one's agents; `act` is the reassign's. */
  | "reassigned"
  /** An agent's start undone (its runner refused it): the stop it lifted stands again. */
  | "start-undone"
  /** A Project's creator, its admin as the Project was made (GitHub's rule, githost#133). */
  | "project-made"
  /** A Project made before its creator was its admin: the creator made its admin since (githost#133). */
  | "project-creator";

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

/** An act as it goes with the work it causes in another object, whose entries carry it. */
type AuditCause = Pick<AuditAct, "act" | "by" | "admin" | "through">;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const BY_KINDS: readonly AuditBy["kind"][] = [
  "user",
  "agent",
  "connector",
  "account",
];
const THROUGH_KINDS: readonly AuditThrough["kind"][] = [
  "signed-in",
  "token",
  "session",
  "browser",
  "connector",
];
const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const textOrNull = (v: unknown): string | null =>
  typeof v === "string" ? v : null;

/** Who acted, as another object sent it: only the fields an AuditBy has, so nothing else reaches an entry. */
function parseBy(v: unknown): AuditBy | null {
  if (!isRecord(v) || !isId(v["id"])) return null;
  const kind = BY_KINDS.find((k) => k === v["kind"]);
  const chain = v["chain"];
  if (kind === undefined || !Array.isArray(chain) || !chain.every(isId))
    return null;
  const owner = v["owner"];
  return { kind, id: v["id"], owner: isId(owner) ? owner : null, chain };
}

function parseThrough(v: unknown): AuditThrough | null {
  if (!isRecord(v)) return null;
  const kind = THROUGH_KINDS.find((k) => k === v["kind"]);
  return kind === undefined
    ? null
    : { kind, id: textOrNull(v["id"]), session: textOrNull(v["session"]) };
}

/**
 * An actor as another object sent it (Keys' writes carry the caller's): who, through what, their login.
 * `by` null when it names nobody this version can read.
 */
function parseActor(v: unknown): AuditActor | null {
  if (!isRecord(v)) return null;
  const login = v["login"];
  return {
    by: parseBy(v["by"]),
    through: parseThrough(v["through"]),
    login: typeof login === "string" ? login : null,
  };
}

/** A cause as another object sent it; null for one this version can't read, which names nobody. */
function parseCause(v: unknown): AuditCause | null {
  if (!isRecord(v) || typeof v["act"] !== "string") return null;
  return {
    act: v["act"],
    by: parseBy(v["by"]),
    admin: v["admin"] === true,
    through: parseThrough(v["through"]),
  };
}

type AuditWhat =
  /** The repository itself: made (whose, and who could see it then), deleted, restored, purged. */
  | "repository"
  /** An account itself: revoked, retired or restored, at its own object. */
  | "account"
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
  /** A rule skipped: a push or merge the branch's rule would refuse, let through because whoever made it may bypass the rule. */
  | "bypass"
  | "webhook"
  | "visibility"
  | "owner"
  /** An agent itself, `on` it: made (whose, its grant), retired, revoked, restored, renewed. */
  | "agent"
  /** An agent's stop: its mark as it stood (who, as what, when), null when none stands. Never the why. */
  | "stop"
  /** An agent's budget: what it may spend (`allotted`, micro-dollars), as it stood. */
  | "funds"
  /** An agent's creator, who answers for it: reassigned, or passed up when its creator stopped. */
  | "creator"
  /** That an agent's goal was set (its version); the words are kept apart, where they can be taken out. */
  | "goal"
  /** The model and effort chosen for an agent's next session, as they stood; null where nobody chose. */
  | "model"
  /**
   * An export a backup token (`instance_export`, program#375) started, at its account: which token,
   * and the repository (its id) or the accounts (null). A read, not a change of access, written so
   * whoever sees an export can tell which token did it and revoke that one.
   */
  | "export"
  /**
   * Someone in an agent's machine (program#394), `on` the agent, by them: `{op}` is `open` (arriving at its
   * files), `shell` (a shell opened), `closed` (a shell ended), `take` (a file or folder taken out) or `put`
   * (a file put in). Never a
   * path, which could hold a secret: what was done, and when, so the agent's next reader knows someone was
   * in there and can tell their acts, done with the agent's own token, from the agent's.
   */
  | "machine"
  /**
   * A push protection bypass taken (GitHub's push-protection-bypasses), `on` the repository, by the pusher whose
   * push was refused: its placeholder, reason, the commit the token was found in, and until when. Never the token.
   */
  | "push-protection-bypass"
  /**
   * An issue made from an issue file, or walked one more commit of it (issues-import.ts), `on` the
   * repository: the issue's number, the commit taken, the identity mapping relied on (its commit, and
   * the account that committed it), and how many parts were credited each way. A write of history, not
   * of access, written so whoever reads an imported issue can tell who brought it in and on whose word
   * its authors are named.
   */
  | "import"
  /**
   * A web sign-in link a person's full personal token made for them, `on` their account (`link:
   * "made"`, when it expires), and its use (`link: "used"`, the web session it opened). Names the
   * token by its id, never the link or its code.
   */
  | "sign-in";

/** Whose access it is. `everyone` in the organization `id`. */
interface AuditWho {
  /**
   * `workflows`: a repository's CI workflows, by the repository's keys scope (`r12`), given a key. `mirror`:
   * its mirror (githost's own push of it to GitHub), by the same scope, given a key.
   */
  readonly kind: "account" | "team" | "everyone" | "workflows" | "mirror";
  readonly id: number | string;
}

/** What the access is to. `account`: an account's own reach, as a token of its carries it. */
interface AuditOn {
  readonly kind:
    | "repository"
    | "organization"
    | "team"
    | "key"
    | "computer"
    | "account"
    | "agent"
    /** A Project, by its id: who holds a role on it (its collaborators). */
    | "project";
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

/** A copy on its way to a Tenant: the entry's text as it was written, and its seq here. */
interface AuditCopy {
  readonly seq: number;
  readonly home: number;
  readonly entry: string;
  /** What the accounts in it were called then, as far as this object knows. */
  readonly names: readonly AuditNamedAccount[];
}

/** What an object sends a Tenant (`POST /audit/copies`): `origin`, its own name, as `r7`. */
interface AuditCopiesBody {
  readonly origin: string;
  readonly copies: readonly Omit<AuditCopy, "home">[];
}

interface AuditNamedAccount {
  readonly id: number;
  readonly name: string;
}

/**
 * An entry as a reader is given it: where it was written (`origin`, as `r7`; null for this object's
 * own), the entry, and what the accounts and the repository it names were called then, as far as
 * this object knows.
 */
interface AuditListed {
  readonly seq: number;
  readonly origin: string | null;
  readonly entry: AuditEntry;
  readonly names: readonly AuditNamedAccount[];
  /** The teams it names (as `who` or `on`), by slug: as they were then where that's known, else as now. */
  readonly teams: readonly AuditNamedAccount[];
  readonly repository: string | null;
}

/** A page of entries, newest first: `next` is the seq to read on before, null at the start. */
interface AuditPage {
  readonly entries: readonly AuditListed[];
  readonly next: number | null;
}

/** What the claims say about who acts, and their login now (for audit_names). */
interface AuditActor {
  readonly by: AuditBy | null;
  readonly through: AuditThrough | null;
  readonly login: string | null;
}

const NOBODY: AuditActor = { by: null, through: null, login: null };

/** Who `opened` says is acting: actorOfClaims for its claims. */
const actorOf = (opened: OpenedClaims | undefined): AuditActor =>
  actorOfClaims(opened?.claims);

/** Who `outer` says is acting: a principal's seal, one nested in a service's claim, or a bare id. */
function actorOfClaims(outer: Claims | undefined): AuditActor {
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

/** A new act by whoever `outer` says is acting, for work that begins in another object. */
function causeOf(outer: Claims | undefined, admin = false): AuditCause {
  const { by, through } = actorOfClaims(outer);
  return { act: crypto.randomUUID(), by, admin, through };
}

export type {
  AuditBy as By,
  AuditThrough as Through,
  AuditFrom as From,
  AuditWhy as Why,
  AuditAct as Act,
  AuditCause as Cause,
  AuditWhat as What,
  AuditWho as Who,
  AuditOn as On,
  AuditState as State,
  AuditDef as Def,
  AuditEntry as Entry,
  AuditNamed as Named,
  AuditActor as Actor,
  AuditCopy as Copy,
  AuditCopiesBody as CopiesBody,
  AuditNamedAccount as NamedAccount,
  AuditListed as Listed,
  AuditPage as Page,
};
export { NOBODY, actorOf, actorOfClaims, causeOf, parseActor, parseCause };
