// An organization's audit log as its owners read it (Settings › Audit log): the Tenant's GET /audit
// on the viewer's seal, newest first, each entry put in words. The Tenant refuses anyone but an
// owner, so a page never shows it to a member.
//
// Bounds, in subrequests: auditOf 1 (the Tenant).

import type * as Audit from "@githost/lib/audit";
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
  /** Who, by the name they had then; null for nobody (a date passing) or a name not known. */
  readonly by: string | null;
  readonly admin: boolean;
  readonly what: string;
  readonly why: string | null;
  /** What it was to: `repository octo/app`, `account mona`, `agent 41`. */
  readonly on: string;
  /** Whose access, when it's someone's. */
  readonly who: string | null;
  readonly before: string | null;
  readonly after: string | null;
}

const words = (v: Audit.State | null): string | null =>
  v === null ? null : JSON.stringify(v);

function rowOf(org: string, l: Audit.Listed): AuditRow {
  const { entry: e } = l;
  const named = (id: number | string): string =>
    l.names.find((n) => n.id === Number(id))?.name ?? `#${String(id)}`;
  return {
    seq: l.seq,
    at: e.at,
    by: e.by === null ? null : named(e.by.id),
    admin: e.admin,
    what: e.what,
    why: e.from?.why ?? null,
    on:
      e.on.kind === "repository"
        ? `repository ${l.repository === null ? `#${String(e.on.id)}` : `${org}/${l.repository}`}`
        : `${e.on.kind} ${e.on.kind === "account" ? named(e.on.id) : String(e.on.id)}`,
    who:
      e.who === null
        ? null
        : e.who.kind === "account"
          ? named(e.who.id)
          : `${e.who.kind} ${String(e.who.id)}`,
    before: words(e.before),
    after: words(e.after),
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
