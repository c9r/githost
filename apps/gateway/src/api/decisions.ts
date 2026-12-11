// `/api/v3/repos/:owner/:repo/decisions[...]`: decisions and delegation, a githost extension
// (program repository, projects/platform/notebooks/delegation.md; docs/API.md "Delegation").
//
// Subrequests: authorize() (≤3) + 1 Repo DO call = 4 on every route. Inside the Repo DO, an act
// that names a new principal (a delegate, a standing rule's delegate, an ask's addressee) or
// approves a Bot's change makes at most one Account DO call of its own, reported in
// `x-githost-do-subrequests` (tests/api/budget.mjs holds both).

import { ghBody, ghFail, ghJson, noContent, type Route, type V3Ctx } from "./v3";
import { perPage } from "../events/paging";
import { roleOf, type Decider, type DecisionAct, type DecisionKind } from "../auth/can";
import { normalizePattern, validPattern } from "../patterns";
import { simpleUser } from "./shapes";

const R = "/repos/:owner/:repo/decisions";
const KINDS: DecisionKind[] = ["review", "merge", "run_approval", "ask"];
const ACTS: DecisionAct[] = ["approve", "feedback", "delegate", "take_back"];
const DO_HEADER = "x-githost-do-subrequests";

export function deciderOf(c: V3Ctx): Decider {
  const s = c.subject;
  return { id: s.id, login: s.login, type: s.type, owner: s.owner, role: c.policy ? roleOf(s, c.policy) : null, siteAdmin: s.siteAdmin };
}

const actorOf = (c: V3Ctx) => ({ repo: c.full!.handle, name: c.actor.name, kind: c.actor.kind, id: c.actor.id, owner: c.actor.owner });
const iso = (ms: number | null | undefined) => (ms == null ? null : new Date(ms).toISOString());
type P = { id: number; login: string; type?: string };
const who = (c: V3Ctx, p: P | null | undefined) => (p ? simpleUser(c.origin, { id: p.id || undefined, login: p.login, type: p.type === "Bot" ? "Bot" : "User" }) : null);

function base(c: V3Ctx): string {
  return `${c.origin}/api/v3/repos/${c.full!.owner}/${c.full!.name}`;
}

/** The Decision as the API shows it: users as GitHub's simple users, times as ISO 8601. */
// biome-ignore lint/suspicious/noExplicitAny: the DO's record crosses RPC as plain data
export function decisionOut(c: V3Ctx, d: any) {
  const b = base(c);
  const subject =
    d.kind === "run_approval"
      ? { type: "WorkflowRun", id: d.subject, url: `${b}/actions/runs/${d.subject}` }
      : { type: d.ref === null && d.kind === "ask" ? "Issue" : "PullRequest", number: d.subject, title: d.title, url: `${b}/${d.ref === null && d.kind === "ask" ? "issues" : "pulls"}/${d.subject}` };
  const viewer = d.viewer
    ? {
        ...d.viewer,
        delegate: d.viewer.delegate.allowed
          ? { ...d.viewer.delegate, suggested: d.viewer.delegate.suggested.map((x: P) => who(c, x)), asker: who(c, d.viewer.delegate.asker) }
          : d.viewer.delegate,
      }
    : undefined;
  return {
    id: d.id,
    url: `${b}/decisions/${d.id}`,
    kind: d.kind,
    subject,
    ref: d.ref,
    question: d.question,
    state: d.state,
    asked_by: who(c, d.asked_by),
    asked_of: who(c, d.asked_of),
    holder: who(c, d.holder),
    chain: d.chain.map((h: { from: P; to: P; note: string | null; standing_rule: number | null; at: number }) => ({
      from: who(c, h.from),
      to: who(c, h.to),
      note: h.note,
      standing_rule: h.standing_rule,
      at: iso(h.at),
    })),
    delegated_by: d.chain.map((h: { from: P }) => who(c, h.from)),
    decided_by: who(c, d.decided_by),
    decided_at: iso(d.decided_at),
    note: d.note,
    counts: d.counts,
    self_approval: d.self_approval,
    standing_rule: d.standing_rule,
    author: d.author ? { login: d.author.login } : null,
    created_at: iso(d.created_at),
    updated_at: iso(d.updated_at),
    ...(viewer ? { viewer } : {}),
  };
}

// biome-ignore lint/suspicious/noExplicitAny: plain data from the DO
function ruleOut(c: V3Ctx, r: any) {
  return {
    id: r.id,
    url: `${base(c)}/decisions/rules/${r.id}`,
    delegator: who(c, r.delegator),
    delegate: who(c, r.delegate),
    kinds: r.kinds,
    refs: r.refs,
    expires_at: iso(r.expires_at),
    expires_in_days: r.expires_in_days,
    expiring: r.expiring,
    note: r.note,
    created_at: iso(r.created_at),
  };
}

function unwrap<T>(r: unknown): T {
  // biome-ignore lint/suspicious/noExplicitAny: an RPC Result
  const x = r as any;
  if (x && "error" in x) ghFail(x.status, x.error);
  return x.ok as T;
}

const str = (v: unknown, field: string, max: number): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.length > max) ghFail(422, `${field} must be a string of at most ${max} characters`);
  return v as string;
};

function patterns(v: unknown, field: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 20 || !v.every((x) => validPattern(x))) ghFail(422, `${field} must be a list of at most 20 ref patterns`);
  return (v as string[]).map((x) => normalizePattern(x));
}

function needUser(c: V3Ctx): void {
  if (c.subject.type === "Anonymous" || !c.subject.id) ghFail(401, "Requires authentication");
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: R,
    action: "metadata:read",
    async handler(c) {
      const q = c.url.searchParams;
      const state = (q.get("state") ?? "open") as "open" | "closed" | "all";
      if (!["open", "closed", "all"].includes(state)) ghFail(422, "state must be open, closed or all");
      const kind = q.get("kind") as DecisionKind | null;
      if (kind && !KINDS.includes(kind)) ghFail(422, `kind must be one of ${KINDS.join(", ")}`);
      const f = q.get("for");
      const forLogin = f === "@me" ? (needUser(c), c.subject.login) : f;
      const subject = q.get("subject") ? Number(q.get("subject")) : null;
      const page = Math.max(1, Number(q.get("page") ?? 1) || 1);
      const out = await c.repo.decisionsList(deciderOf(c), { state, kind, forLogin, subject, page, perPage: perPage(c.url) });
      // The router adds a weak ETag to every 200 JSON answer: a poll that changed nothing is a 304.
      return ghJson(out.items.map((d) => decisionOut(c, d)), 200, { "x-total-count": String(out.total) });
    },
  },
  {
    method: "POST",
    pattern: R,
    action: "issues:write",
    async handler(c) {
      needUser(c);
      const b = await ghBody(c.req);
      const kind = b.kind as DecisionKind;
      if (kind !== "ask" && kind !== "merge") ghFail(422, "kind must be ask or merge (reviews and run approvals are asked by their own flows)");
      const subject = Number(b.subject);
      if (!Number.isInteger(subject) || subject < 1) ghFail(422, "subject must be an issue or pull request number");
      const askedOf = str(b.asked_of, "asked_of", 100) ?? ghFail(422, "asked_of is required");
      const question = str(b.question, "question", 2000);
      if (kind === "ask" && !question) ghFail(422, "an ask needs a question");
      const out = unwrap<{ decision: unknown; calls: number }>(await c.repo.decisionAsk(actorOf(c), deciderOf(c), { kind, subject, asked_of: askedOf!, question }));
      return ghJson(decisionOut(c, out.decision), 201, { [DO_HEADER]: String(out.calls) });
    },
  },
  {
    method: "GET",
    pattern: `${R}/rules`,
    action: "metadata:read",
    async handler(c) {
      needUser(c);
      const all = c.url.searchParams.get("all") === "1" && c.can("members:admin").ok;
      return ghJson((await c.repo.decisionRules(deciderOf(c), all)).map((r) => ruleOut(c, r)));
    },
  },
  {
    method: "POST",
    pattern: `${R}/rules`,
    action: "issues:write",
    async handler(c) {
      needUser(c);
      const b = await ghBody(c.req);
      const delegate = str(b.delegate, "delegate", 100) ?? ghFail(422, "delegate is required");
      const kinds = Array.isArray(b.kinds) && b.kinds.length && b.kinds.every((k) => KINDS.includes(k as DecisionKind)) ? (b.kinds as DecisionKind[]) : ghFail(422, `kinds: a list of ${KINDS.join(", ")}`);
      let expires: number | null = null;
      if (b.expires_at != null) {
        expires = typeof b.expires_at === "string" ? Date.parse(b.expires_at) : NaN;
        if (Number.isNaN(expires)) ghFail(422, "expires_at must be an ISO 8601 time");
      }
      const out = unwrap<{ rule: unknown; calls: number }>(
        await c.repo.decisionRuleCreate(actorOf(c), deciderOf(c), { delegate: delegate!, kinds: [...new Set(kinds)], refs: patterns(b.refs, "refs"), expires_at: expires, note: str(b.note, "note", 2000) }),
      );
      return ghJson(ruleOut(c, out.rule), 201, { [DO_HEADER]: String(out.calls) });
    },
  },
  {
    method: "DELETE",
    pattern: `${R}/rules/:id`,
    action: "issues:write",
    async handler(c) {
      needUser(c);
      const id = Number(c.params.id);
      if (!Number.isInteger(id)) ghFail(404, "Not Found");
      if (!unwrap(await c.repo.decisionRuleDelete(actorOf(c), deciderOf(c), id, c.can("members:admin").ok))) ghFail(404, "Not Found");
      return noContent();
    },
  },
  {
    method: "GET",
    pattern: `${R}/settings`,
    action: "metadata:read",
    async handler(c) {
      return ghJson(await c.repo.decisionSettings());
    },
  },
  {
    method: "PUT",
    pattern: `${R}/settings`,
    action: "members:admin",
    async handler(c) {
      const b = await ghBody(c.req);
      const s: { allow_delegated_self_approval?: string[]; standing?: boolean } = {};
      if (b.allow_delegated_self_approval !== undefined) s.allow_delegated_self_approval = patterns(b.allow_delegated_self_approval, "allow_delegated_self_approval");
      if (b.standing !== undefined) s.standing = typeof b.standing === "boolean" ? b.standing : ghFail(422, "standing must be true or false");
      return ghJson(unwrap(await c.repo.decisionSettingsPut(actorOf(c), s)));
    },
  },
  {
    method: "GET",
    pattern: `${R}/:id`,
    action: "metadata:read",
    async handler(c) {
      const id = Number(c.params.id);
      const d = Number.isInteger(id) ? await c.repo.decisionGet(id, deciderOf(c)) : null;
      return d ? ghJson(decisionOut(c, d)) : ghFail(404, "Not Found");
    },
  },
  {
    method: "POST",
    pattern: `${R}/:id`,
    action: "issues:write",
    async handler(c) {
      needUser(c);
      const id = Number(c.params.id);
      if (!Number.isInteger(id)) ghFail(404, "Not Found");
      const b = await ghBody(c.req);
      const action = b.action as DecisionAct;
      if (!ACTS.includes(action)) ghFail(422, `action must be one of ${ACTS.join(", ")}`);
      const out = unwrap<{ decision: unknown; calls: number }>(
        await c.repo.decisionAct(actorOf(c), deciderOf(c), { id, action, to: str(b.to, "to", 100), note: str(b.note, "note", 2000) }),
      );
      return ghJson(decisionOut(c, out.decision), 200, { [DO_HEADER]: String(out.calls) });
    },
  },
];
