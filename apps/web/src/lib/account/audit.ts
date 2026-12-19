// An organization's audit log as its owners read it (Settings › Audit log): the Tenant's GET /audit
// on the viewer's seal, newest first, each entry put in words. The Tenant refuses anyone but an
// owner, so a page never shows it to a member.
//
// The Tenant names everyone and every team an entry names: as they were called then, or as now where
// the log kept no name. Where neither is there (a team since deleted, a directory that didn't answer),
// the sentence says the number.
//
// Bounds, in subrequests: auditOf 1 (the Tenant).

import { modelLabel } from "@githost/lib/agent-model";
import type * as Audit from "@githost/lib/audit";
import * as Tenant from "@githost/repo/tenant";
import { moment } from "../format.ts";
import { branch, ruleWords } from "./rule-words.ts";
import type { Services } from "../services/request";

/** Entries a page lists. */
export const AUDIT_PAGE = 50;

/** The `what`s and `why`s a page filters by: short fixed words. */
export const auditWord = (w: string): boolean => /^[a-z][a-z-]{0,39}$/.test(w);

/** One entry as the list shows it. */
export interface AuditRow {
  readonly seq: number;
  readonly at: number;
  /** Who, by the name they had then; null for nobody (a date passing). */
  readonly by: string | null;
  readonly admin: boolean;
  /** The kind of change (Audit.What), the filter's word, and it in words. */
  readonly what: string;
  readonly whatWords: string;
  /** What it followed from (Audit.Why), the filter's word, and it in words; null when someone did it directly. */
  readonly why: string | null;
  readonly whyWords: string | null;
  /** What it was to: `routing`, `routing/app`, `mona`, `agent 41`. */
  readonly on: string;
  /** Whose access, when it's someone's: `mona`, `everyone in routing`, `team 3`. */
  readonly who: string | null;
  /** What happened, as one sentence an owner reads without the field names: "ines gave rhea Write on geo/atlas". */
  readonly sentence: string;
  /** What moved, field by field, in words: the entry keeps its whole state, the page shows the part that moved. */
  readonly changes: readonly AuditChange[];
}

/** One field that moved: its name and both sides in words ("—" where it wasn't there). */
export interface AuditChange {
  readonly name: string;
  readonly before: string;
  readonly after: string;
}

/** Each kind of change in words; one not listed reads as its word. */
const WHAT: Readonly<Record<string, string>> = {
  repository: "repository",
  account: "account",
  role: "role",
  "shut-out": "shut out",
  member: "membership",
  "base-role": "base permissions",
  team: "team",
  "team-member": "team membership",
  invitation: "invitation",
  grant: "agent's grant",
  token: "token",
  key: "key",
  "key-use": "who may use a key",
  "computer-use": "who may use a computer",
  rule: "branch rule",
  bypass: "branch rule skipped",
  "push-protection-bypass": "push protection bypassed",
  import: "issue imported from a file",
  webhook: "webhook",
  visibility: "visibility",
  owner: "owner",
  agent: "agent",
  stop: "suspension",
  funds: "budget",
  creator: "creator",
  goal: "goal",
};

/** What a change followed from, in words; one not listed reads as its word. */
const WHY: Readonly<Record<string, string>> = {
  "already-there": "already there when recording began",
  restored: "restored from a backup",
  "no-owner": "as no owner could act",
  "organization-made": "as the organization was made",
  "repository-made": "as the repository was made",
  "chain-roles-removed": "chain roles taken back",
  "repository-purged": "as the repository was purged",
  "repository-transferred": "with a transfer",
  "window-ended": "as a deleted repository's 90 days ended",
  "with-repository": "with the repository it belongs to",
  "key-deleted": "as the key was deleted",
  "maker-shut-out": "as its maker was shut out",
  "maker-left": "as its maker left the organization",
  retired: "as the agent was retired",
  // As entries from before the causes table have it.
  "agent-retired": "as the agent was retired",
  "agent-ended": "as the agent was revoked or retired",
  "revoked-above": "as an agent above it was revoked",
  budget: "as its budget ran out",
  "budget-spent": "as its budget ran out",
  "supervisor-stopped": "as its supervisor was stopped",
  "start-undone": "as its start was undone",
  "project-made": "as its creator made the Project",
  "project-creator": "as the Project's creator",
};

/** A role as people say it: "write" is Write. */
const roleWord = (v: unknown): string | undefined =>
  typeof v === "string" && v !== ""
    ? v.charAt(0).toUpperCase() + v.slice(1).replace(/-/g, " ")
    : undefined;

/** Each field's name in words; one not listed reads as its own word, split at its capitals. */
const FIELD: Readonly<Record<string, string>> = {
  role: "Role",
  refs: "Branches",
  paths: "Folders",
  expiresAt: "Expires",
  visibility: "Visibility",
  state: "State",
  pattern: "Branches",
  base: "Base permissions",
  permissions: "Permissions",
  scopes: "Permissions",
  repos: "Repositories",
  grant: "Grant",
  makesRepos: "Can make repositories",
  repositories: "Repositories",
  full: "Full access",
  allotted: "Budget",
  shutOut: "Shut out",
  givenBy: "Given by",
  givenAt: "Given",
  savedBy: "Saved by",
  savedAt: "Saved",
};
/** A grant's own words for a field, where another kind's differ: a choice's effort is what it runs at. */
const GRANT_FIELD: Readonly<Record<string, string>> = {
  models: "Can start agents on",
  effort: "Starts agents at most at",
};
const fieldName = (k: string, what = ""): string => {
  const known = (what === "grant" ? GRANT_FIELD[k] : undefined) ?? FIELD[k];
  if (known !== undefined) return known;
  const spaced = k.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

/** A grant's permissions in words, the widest first: "write contents, issues; read checks". */
function scopeWords(v: object): string {
  const at = (level: string): string =>
    Object.entries(v)
      .filter(([, l]) => l === level)
      .map(([name]) => name.replace(/_/g, " "))
      .join(", ");
  const levels = ["write", "read"].filter((l) => at(l) !== "");
  return levels.length === 0
    ? "none"
    : levels.map((l) => `${l} ${at(l)}`).join("; ");
}

/** The repositories a grant reaches: every one, or how many, since the entry keeps only their ids. */
const reposWords = (v: readonly unknown[]): string =>
  v.length === 1 ? "1 repository" : `${String(v.length)} repositories`;

/**
 * An agent's grant as its own fields, in the place of the one field the entry keeps it in. Null, an
 * agent with no grant of its own, stays the one field.
 */
function grantOpened(state: Audit.State | null): Audit.State | null {
  const g: unknown = state?.["grant"];
  return typeof g === "object" && g !== null ? { ...g } : state;
}

/** How a list of repositories moved, where its length alone wouldn't say: "3 repositories (1 added, 1 taken off)". */
function reposMoved(before: unknown, after: readonly unknown[]): string {
  if (!Array.isArray(before)) return reposWords(after);
  const added = after.filter((id) => !before.includes(id)).length;
  const off = before.filter((id) => !after.includes(id)).length;
  const how = [
    ...(added > 0 ? [`${String(added)} added`] : []),
    ...(off > 0 ? [`${String(off)} taken off`] : []),
  ].join(", ");
  return `${reposWords(after)}${how === "" ? "" : ` (${how})`}`;
}

/** A field's value in words: dates as dates, money as dollars, "all" for a limit that isn't one. */
function valueWords(
  k: string,
  v: unknown,
  named: (id: number) => string,
  what = "",
): string {
  // What a grant lets its agent start agents on: any, left out; models by their names.
  if (what === "grant" && (k === "models" || k === "effort")) {
    if (v === undefined || v === null) return "any";
    if (Array.isArray(v))
      return v.length === 0
        ? "none"
        : v.map((m) => modelLabel(String(m))).join(", ");
  }
  if (v === undefined) return "—";
  if (k === "rule") return ruleWords(v);
  if ((k === "pattern" || k === "refs") && typeof v === "string")
    return branch(v);
  if (k === "refs" && Array.isArray(v) && v.every((x) => typeof x === "string"))
    return v.length === 0 ? "none" : v.map(branch).join(", ");
  if (k === "scopes" && typeof v === "object" && v !== null)
    return scopeWords(v);
  if (k === "repos") return Array.isArray(v) ? reposWords(v) : "every one";
  if (k === "grant" && v === null) return "none of its own";
  if (v === null) return k === "refs" || k === "paths" ? "all" : "none";
  if (typeof v === "boolean") return v ? "yes" : "no";
  // In the reader's zone.
  if (typeof v === "number" && (k.endsWith("At") || k === "until"))
    return moment(v);
  // Who gave or saved what stood (a key's `givenBy`): an account.
  if (typeof v === "number" && k.endsWith("By")) return named(v);
  if (typeof v === "number" && k === "allotted")
    return `$${(v / 1e6).toFixed(2)}`;
  if (typeof v === "string")
    return k === "role" || k === "base" ? (roleWord(v) ?? v) : v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string"))
    return v.length === 0 ? "none" : v.join(", ");
  return JSON.stringify(v);
}

/** Ids an owner can't act on (a token's, who made it by number): the entry keeps them, the page doesn't show them. */
const UNSHOWN = new Set([
  "token",
  "madeBy",
  "agentsOrg",
  "id",
  "owner",
  "creator",
  "chain",
  "ownerId",
]);
/** Words that say a field sets no limit: worth showing when they changed, not when something was given or taken whole. */
const NO_LIMIT = new Set(["all", "none", "no", "{}", "[]", "—"]);

/** The dates an agent's own entry gets as it ends, and loses as it's restored. */
const ENDINGS = [
  { field: "retiredAt", ended: "retired" },
  { field: "revokedAt", ended: "revoked" },
] as const;

/**
 * The fields that moved between two states, in the order the later one has them. Where the whole of
 * it was given or taken (one side is none), only its limits show: the role is in the sentence, and
 * a field with no limit says nothing.
 */
function changesOf(
  what: string,
  was: Audit.State | null,
  is: Audit.State | null,
  named: (id: number) => string,
): AuditChange[] {
  // A stop's sentence says it all: its mark is who and when, which the entry has.
  if (what === "stop") return [];
  const before = grantOpened(was);
  const after = grantOpened(is);
  // Taken away whole, or a repository made (its sentence says it and how visible): nothing below.
  if (after === null || (what === "repository" && before === null)) return [];
  const whole = before === null;
  const keys = [
    ...new Set([...Object.keys(after), ...Object.keys(before ?? {})]),
  ];
  return (
    keys
      .filter(
        (k) =>
          !UNSHOWN.has(k) &&
          JSON.stringify(before?.[k]) !== JSON.stringify(after[k]),
      )
      .filter((k) => !whole || (k !== "role" && k !== "base"))
      // Its sentence says an agent retired or was revoked, and the entry when.
      .filter((k) => what !== "agent" || !ENDINGS.some((e) => e.field === k))
      // A rule's branches are in its sentence.
      .filter((k) => what !== "rule" || (k !== "pattern" && k !== "refs"))
      .map((k) => ({
        name: fieldName(k, what),
        before: before === null ? "—" : valueWords(k, before[k], named, what),
        after:
          k === "repos" && Array.isArray(after[k])
            ? reposMoved(before?.[k], after[k])
            : valueWords(k, after[k], named, what),
      }))
      .filter((c) => !whole || !NO_LIMIT.has(c.after))
  );
}

/**
 * One sentence for an entry: who did what to whose access, on what. Given (no state before), taken
 * (none after) or changed. The kinds owners meet most say it in their own words; any other says it
 * in the kind's word, and the fields under it spell out what moved.
 */
function sentenceOf(
  r: Omit<AuditRow, "sentence" | "changes">,
  before: Audit.State | null,
  after: Audit.State | null,
  accepted: boolean,
  named: (id: number) => string,
  /** The account that did it. */
  byId: number | null,
): string {
  const by = r.by ?? "githost";
  const who = r.who ?? r.on;
  const role = (st: Audit.State | null): string | undefined =>
    roleWord(st?.["role"] ?? st?.["base"]);
  const lower = (st: Audit.State | null, or: string): string =>
    (role(st) ?? or).toLowerCase();
  const made = before === null;
  const gone = after === null;
  switch (r.what) {
    case "role":
      if (made && accepted)
        return `${who} got ${role(after) ?? "a role"} on ${r.on} by accepting an invitation`;
      if (made && r.by !== null && r.by === r.who)
        return `${by} gave themselves ${role(after) ?? "a role"} on ${r.on}`;
      if (made)
        return `${by} gave ${who} ${role(after) ?? "a role"} on ${r.on}`;
      if (gone)
        return `${by} took ${who}’s ${role(before) ?? "role"} on ${r.on} away`;
      return role(before) !== role(after)
        ? `${by} changed ${who}’s role on ${r.on} from ${role(before) ?? "none"} to ${role(after) ?? "none"}`
        : `${by} changed what ${who}’s ${role(after) ?? "role"} on ${r.on} reaches`;
    case "member":
      if (made && accepted)
        return `${who} joined ${r.on} as ${lower(after, "member")} by accepting an invitation`;
      if (made)
        return `${by} added ${who} to ${r.on} as ${lower(after, "member")}`;
      if (gone) return `${by} removed ${who} from ${r.on}`;
      return `${by} made ${who} ${lower(after, "member")} of ${r.on}`;
    case "invitation":
      if (made)
        return `${by} invited ${who} to ${r.on} as ${lower(after, "member")}`;
      if (gone && accepted) return `${who} accepted an invitation to ${r.on}`;
      if (gone) return `${who}’s invitation to ${r.on} ended`;
      return `${by} changed ${who}’s invitation to ${r.on}`;
    case "base-role":
      return made
        ? `${by} set what everyone in ${r.on} gets to ${role(after) ?? "none"}`
        : `${by} changed what everyone in ${r.on} gets from ${role(before) ?? "none"} to ${role(after) ?? "none"}`;
    case "repository":
      return made
        ? `${by} made ${r.on}${typeof after?.["visibility"] === "string" ? `, ${after["visibility"]}` : ""}`
        : gone
          ? `${by} deleted ${r.on}`
          : `${by} changed ${r.on}`;
    case "rule": {
      const p = (after ?? before)?.["pattern"] ?? (after ?? before)?.["refs"];
      const on = typeof p === "string" ? ` for ${branch(p)}` : "";
      return `${by} ${made ? "added" : gone ? "removed" : "changed"} a branch rule on ${r.on}${on}`;
    }
    case "bypass":
      return `${by} went past a branch rule on ${r.on}`;
    case "token":
      return `${by} ${made ? "made" : gone ? "revoked" : "changed"} a token for ${who}`;
    case "grant":
      return made
        ? `${by} set what ${r.on} may do`
        : gone
          ? `${by} took ${r.on}’s grant away`
          : `${by} changed what ${r.on} may do`;
    case "stop":
      return gone
        ? `${by} lifted ${r.on}’s suspension`
        : `${by} suspended ${r.on}`;
    case "creator": {
      const to = after?.["creator"];
      if (r.why === null && to === byId) return `${by} adopted ${r.on}`;
      return typeof to === "number"
        ? `${by} moved ${r.on} under ${named(to)}`
        : `${by} changed who ${r.on} works for`;
    }
    case "goal":
      return made
        ? `${by} gave ${r.on} a goal`
        : `${by} changed ${r.on}’s goal`;
    case "agent": {
      const end = ENDINGS.find(
        (e) => !made && !gone && before[e.field] !== after[e.field],
      );
      if (end !== undefined)
        return typeof after?.[end.field] === "number"
          ? `${by} ${end.ended} ${r.on}`
          : `${by} restored ${r.on}`;
      return made
        ? `${by} made ${r.on}`
        : gone
          ? `${by} retired ${r.on}`
          : `${by} changed ${r.on}`;
    }
    case "team-member":
      return made
        ? `${by} added ${who} to ${r.on}`
        : gone
          ? `${by} removed ${who} from ${r.on}`
          : `${by} changed ${who}’s place in ${r.on}`;
    default: {
      const thing = `${r.whatWords}${r.who !== null ? ` for ${r.who}` : ""} on ${r.on}`;
      return made
        ? `${by} gave ${thing}`
        : gone
          ? `${by} took away ${thing}`
          : `${by} changed ${thing}`;
    }
  }
}

/**
 * One entry in words. `accepted`: its act is someone taking up an invitation, which ends the
 * invitation and gives the role or the membership at once (acceptedActs).
 */
export function rowOf(
  org: string,
  l: Audit.Listed,
  accepted = false,
): AuditRow {
  const { entry: e } = l;
  const named = (id: number | string): string =>
    l.names.find((n) => n.id === Number(id))?.name ?? `account ${String(id)}`;
  const team = (id: number | string): string =>
    `team ${l.teams.find((n) => n.id === Number(id))?.name ?? String(id)}`;
  const why = e.from?.why ?? null;
  const row = {
    seq: l.seq,
    at: e.at,
    by: e.by === null ? null : named(e.by.id),
    admin: e.admin,
    what: e.what,
    whatWords: WHAT[e.what] ?? e.what,
    why,
    whyWords: why === null ? null : (WHY[why] ?? why),
    on:
      e.on.kind === "repository"
        ? l.repository === null
          ? `repository ${String(e.on.id)}`
          : `${org}/${l.repository}`
        : e.on.kind === "organization"
          ? org
          : e.on.kind === "account" || e.on.kind === "agent"
            ? named(e.on.id)
            : e.on.kind === "team"
              ? team(e.on.id)
              : `${e.on.kind} ${String(e.on.id)}`,
    who:
      e.who === null
        ? null
        : e.who.kind === "account"
          ? named(e.who.id)
          : e.who.kind === "team"
            ? team(e.who.id)
            : e.who.kind === "everyone"
              ? `everyone in ${org}`
              : `${e.who.kind} ${String(e.who.id)}`,
  };
  return {
    ...row,
    sentence: sentenceOf(
      row,
      e.before,
      e.after,
      accepted,
      named,
      e.by === null ? null : Number(e.by.id),
    ),
    changes: changesOf(e.what, e.before, e.after, named),
  };
}

/**
 * The acts among `entries` in which someone took up an invitation: the invitation ended, and the same
 * person did it and got a role or a membership, all in one act. An acceptance cut in two by the
 * page's edge isn't seen, and its half reads plainly.
 */
export function acceptedActs(entries: readonly Audit.Listed[]): Set<string> {
  const self = (e: Audit.Entry): boolean =>
    e.by !== null &&
    e.who?.kind === "account" &&
    Number(e.who.id) === Number(e.by.id);
  const ended = new Set(
    entries
      .filter(
        ({ entry: e }) =>
          e.what === "invitation" && e.after === null && self(e),
      )
      .map((l) => l.entry.act),
  );
  return new Set(
    entries
      .filter(
        ({ entry: e }) =>
          (e.what === "role" || e.what === "member") &&
          e.before === null &&
          self(e) &&
          ended.has(e.act),
      )
      .map((l) => l.entry.act),
  );
}

/** A page of `tenantId`'s log before `before` (a seq), filtered; `next` the seq to read on before. */
export async function auditOf(
  s: Services,
  org: string,
  tenantId: number,
  q: { before: number | null; what: string | null; why: string | null },
): Promise<{ items: AuditRow[]; next: string | null }> {
  const page = await s.withSeal(async (on) => {
    s.budget.spend("tenant audit log");
    return Tenant.auditLog(
      { TenantDomain: (await s.env()).TenantDomain, token: on ?? undefined },
      { tenantId },
      { before: q.before, limit: AUDIT_PAGE, what: q.what, why: q.why },
    );
  });
  const accepted = acceptedActs(page.entries);
  return {
    items: page.entries.map((l) => rowOf(org, l, accepted.has(l.entry.act))),
    next: page.next === null ? null : String(page.next),
  };
}
