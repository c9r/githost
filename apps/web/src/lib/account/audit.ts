// An organization's audit log as its owners read it (Settings › Audit log): the Tenant's GET /audit
// on the viewer's seal, newest first, each entry put in words. The Tenant refuses anyone but an
// owner, so a page never shows it to a member.
//
// Bounds, in subrequests: auditOf 1 (the Tenant).

import type * as Audit from "@githost/lib/audit";
import { moment } from "../format.ts";
import * as Tenant from "@githost/repo/tenant";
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
  readonly before: string | null;
  readonly after: string | null;
}

/** Each kind of change in words; one not listed reads as its word. */
const WHAT: Readonly<Record<string, string>> = {
  repository: "repository",
  account: "account",
  role: "role",
  "shut-out": "shut out",
  member: "membership",
  "base-role": "base role",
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
  import: "issue imported from a file",
  webhook: "webhook",
  visibility: "visibility",
  owner: "owner",
  agent: "agent",
  stop: "stop",
  funds: "budget",
  creator: "creator",
  goal: "goal",
};

/** What a change followed from, in words; one not listed reads as its word. */
const WHY: Readonly<Record<string, string>> = {
  "already-there": "already there when recording began",
  restored: "restored from a backup",
  "organization-made": "as the organization was made",
  "repository-made": "as the repository was made",
  "chain-roles-removed": "chain roles taken back",
  "repository-purged": "as the repository was purged",
  "repository-transferred": "with a transfer",
  "window-ended": "as a deleted repository's 90 days ended",
  "key-deleted": "as the key was deleted",
  "maker-shut-out": "as its maker was shut out",
  "maker-left": "as its maker left the organization",
  "agent-retired": "as the agent was retired",
  "revoked-above": "as an agent above it was revoked",
  "budget-spent": "as its budget ran out",
  "supervisor-stopped": "as its supervisor was stopped",
  "start-undone": "as its start was undone",
  "project-made": "as its creator made the Project",
  "project-creator": "as the Project's creator",
};

/** A state's keys as a reader says them; one not listed reads as its words split. */
const KEYS: Readonly<Record<string, string>> = {
  refs: "branches",
  paths: "folders",
  shutOut: "shut out",
  expiresAt: "expires",
  givenBy: "given by",
  givenAt: "given",
  savedBy: "saved by",
  savedAt: "saved",
  sentDespite: "sent despite",
  ownerId: "owner",
};

const keyWords = (k: string): string =>
  KEYS[k] ?? k.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

/** A value in words: a time in the reader's zone, an account by its name, a list joined. */
function valueWords(
  v: unknown,
  k: string,
  named: (id: number) => string,
): string {
  if (typeof v === "number" && (k.endsWith("At") || k === "until"))
    return moment(v);
  if (typeof v === "number" && k.endsWith("By")) return named(v);
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (Array.isArray(v))
    return v.length === 0
      ? "none"
      : v.map((x) => valueWords(x, k, named)).join(", ");
  if (typeof v === "object" && v !== null)
    return stateWords(v, named) ?? "nothing";
  return "";
}

/** A state in words, as `role read · branches main, release/*`: what's unset (null) is left out. */
function stateWords(v: object, named: (id: number) => string): string | null {
  const parts = Object.entries(v)
    .filter(([, x]) => x !== null && x !== undefined)
    .map(([k, x]) => `${keyWords(k)} ${valueWords(x, k, named)}`);
  return parts.length === 0 ? null : parts.join(" · ");
}

export function rowOf(org: string, l: Audit.Listed): AuditRow {
  const { entry: e } = l;
  const named = (id: number | string): string =>
    l.names.find((n) => n.id === Number(id))?.name ?? `account ${String(id)}`;
  const team = (id: number | string): string => {
    const slug = l.teams.find((n) => n.id === Number(id))?.name;
    return slug === undefined ? `team ${String(id)}` : `team ${slug}`;
  };
  const why = e.from?.why ?? null;
  return {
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
    before: e.before === null ? null : (stateWords(e.before, named) ?? "given"),
    after: e.after === null ? null : (stateWords(e.after, named) ?? "given"),
  };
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
  return {
    items: page.entries.map((l) => rowOf(org, l)),
    next: page.next === null ? null : String(page.next),
  };
}
