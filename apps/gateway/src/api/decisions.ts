// `/api/v3/repos/:owner/:repo/decisions[...]`: decisions and delegation, a githost extension
// (program repository, projects/platform/notebooks/delegation.md; docs/api/record.md "Delegation").
//
// Subrequests: authorize() (≤3) + 1 Repo DO call = 4 on every route. Inside the Repo DO, an act
// that names a new principal (a delegate, an ask's addressee) makes at most one Account DO call
// of its own, reported in `x-githost-do-subrequests` (tests/api/budget.ts holds both).

import { ghBody, ghFail, ghJson, type Route, type V3Ctx } from "./v3";
import { perPage } from "../events/paging";
import {
  roleOf,
  type Decider,
  type DecisionAct,
  type DecisionKind,
} from "../auth/can";
import { simpleUser } from "./shapes";
import type { DecisionJson } from "../repo/decisions";
import type { Result } from "../issues/store";

const R = "/repos/:owner/:repo/decisions";
const KINDS: DecisionKind[] = ["review", "merge", "run_approval", "ask"];
const ACTS: DecisionAct[] = ["approve", "feedback", "delegate", "take_back"];
const DO_HEADER = "x-githost-do-subrequests";

export function deciderOf(c: V3Ctx): Decider {
  const s = c.subject;
  return {
    id: s.id,
    login: s.login,
    type: s.type,
    owner: s.owner,
    // No chain (a person) and an empty one (a root agent) both send none.
    ...(s.chain !== undefined && s.chain.length > 0
      ? { chainIds: s.chain.map((l) => l.id) }
      : {}),
    role: c.policy === null ? null : roleOf(s, c.policy),
    siteAdmin: s.siteAdmin,
  };
}

const actorOf = (c: V3Ctx) => ({
  repo: c.full!.handle,
  name: c.actor.name,
  kind: c.actor.kind,
  ...(c.actor.id !== undefined ? { id: c.actor.id } : {}),
  ...(c.actor.owner !== undefined ? { owner: c.actor.owner } : {}),
  ownerId: c.actor.ownerId ?? null,
  ownerType: c.actor.ownerType ?? null,
  ...(c.actor.chain !== undefined && c.actor.chain.length > 0
    ? { chain: c.actor.chain }
    : {}),
});
const iso = (ms: number | null | undefined) =>
  ms == null ? null : new Date(ms).toISOString();
type P = { id: number; login: string; type?: string };
const who = (c: V3Ctx, p: P | null) =>
  p === null
    ? null
    : simpleUser(c.origin, {
        // An id of 0 is none (matched by login; a deferred item: 0 should not mean absent).
        id: p.id === 0 ? undefined : p.id,
        login: p.login,
        type: p.type === "Bot" ? "Bot" : "User",
      });

function base(c: V3Ctx): string {
  return `${c.origin}/api/v3/repos/${c.full!.owner}/${c.full!.name}`;
}

/** The Decision as the API shows it: users as GitHub's simple users, times as ISO 8601. */
export function decisionOut(c: V3Ctx, d: DecisionJson) {
  const b = base(c);
  const subject =
    d.kind === "run_approval"
      ? {
          type: "WorkflowRun",
          id: d.subject,
          url: `${b}/actions/runs/${d.subject}`,
        }
      : {
          type: d.ref === null && d.kind === "ask" ? "Issue" : "PullRequest",
          number: d.subject,
          title: d.title,
          url: `${b}/${d.ref === null && d.kind === "ask" ? "issues" : "pulls"}/${d.subject}`,
        };
  const viewer =
    d.viewer === undefined
      ? undefined
      : {
          ...d.viewer,
          delegate: d.viewer.delegate.allowed
            ? {
                ...d.viewer.delegate,
                suggested: d.viewer.delegate.suggested.map((x) => who(c, x)),
                asker: who(c, d.viewer.delegate.asker),
              }
            : d.viewer.delegate,
        };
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
    chain: d.chain.map((h) => ({
      from: who(c, h.from),
      to: who(c, h.to),
      note: h.note,
      at: iso(h.at),
    })),
    delegated_by: d.chain.map((h) => who(c, h.from)),
    decided_by: who(c, d.decided_by),
    decided_at: iso(d.decided_at),
    note: d.note,
    counts: d.counts,
    author: d.author === null ? null : { login: d.author.login },
    created_at: iso(d.created_at),
    updated_at: iso(d.updated_at),
    ...(viewer === undefined ? {} : { viewer }),
  };
}

/** A Repo DO Result: its value, or its refusal as a GitHub-shaped error. */
function unwrap<T>(r: Result<T>): T {
  return "error" in r ? ghFail(r.status, r.error) : r.ok;
}

const str = (v: unknown, field: string, max: number): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.length > max)
    ghFail(422, `${field} must be a string of at most ${max} characters`);
  return v as string;
};

function needUser(c: V3Ctx): void {
  // An id of 0 is none (the anonymous subject's, or an account without one yet).
  if (c.subject.type === "Anonymous" || c.subject.id === 0)
    ghFail(401, "Requires authentication");
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: R,
    action: "metadata:read",
    async handler(c) {
      const q = c.url.searchParams;
      const state = (q.get("state") ?? "open") as "open" | "closed" | "all";
      if (!["open", "closed", "all"].includes(state))
        ghFail(422, "state must be open, closed or all");
      // An empty parameter filters nothing, as an absent one.
      const param = (name: string) => {
        const v = q.get(name);
        return v === null || v === "" ? undefined : v;
      };
      const kind = param("kind") as DecisionKind | undefined;
      if (kind !== undefined && !KINDS.includes(kind))
        ghFail(422, `kind must be one of ${KINDS.join(", ")}`);
      const f = param("for");
      const forLogin = f === "@me" ? (needUser(c), c.subject.login) : f;
      const s = param("subject");
      const subject = s === undefined ? undefined : Number(s);
      // Not a number (`?page=x`) is page 1, as anything below 1 is.
      const n = Number(q.get("page") ?? 1);
      const page = Number.isNaN(n) ? 1 : Math.max(1, n);
      const out = await c.repo.decisionsList(deciderOf(c), {
        state,
        kind,
        forLogin,
        subject,
        page,
        perPage: perPage(c.url),
      });
      // The router adds a weak ETag to every 200 JSON answer: a poll that changed nothing is a 304.
      return ghJson(
        out.items.map((d) => decisionOut(c, d)),
        200,
        { "x-total-count": String(out.total) },
      );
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
      if (kind !== "ask" && kind !== "merge")
        ghFail(
          422,
          "kind must be ask or merge (reviews and run approvals are asked by their own flows)",
        );
      const subject = Number(b.subject);
      if (!Number.isInteger(subject) || subject < 1)
        ghFail(422, "subject must be an issue or pull request number");
      const askedOf =
        str(b.asked_of, "asked_of", 100) ?? ghFail(422, "asked_of is required");
      // The question as asked: missing, null and empty are all none.
      const asked = str(b.question, "question", 2000);
      const question = asked === null || asked === "" ? undefined : asked;
      if (kind === "ask" && question === undefined)
        ghFail(422, "an ask needs a question");
      const out = unwrap(
        await c.repo.decisionAsk(actorOf(c), deciderOf(c), {
          kind,
          subject,
          asked_of: askedOf,
          // repo/decisions still spells none null (its family converts it).
          question: question ?? null,
        }),
      );
      return ghJson(decisionOut(c, out.decision), 201, {
        [DO_HEADER]: String(out.calls),
      });
    },
  },
  {
    method: "GET",
    pattern: `${R}/:id`,
    action: "metadata:read",
    async handler(c) {
      const id = Number(c.params.id);
      const d = Number.isInteger(id)
        ? await c.repo.decisionGet(id, deciderOf(c))
        : null;
      return d === null ? ghFail(404, "Not Found") : ghJson(decisionOut(c, d));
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
      if (!ACTS.includes(action))
        ghFail(422, `action must be one of ${ACTS.join(", ")}`);
      const out = unwrap(
        await c.repo.decisionAct(actorOf(c), deciderOf(c), {
          id,
          action,
          to: str(b.to, "to", 100),
          note: str(b.note, "note", 2000),
        }),
      );
      return ghJson(decisionOut(c, out.decision), 200, {
        [DO_HEADER]: String(out.calls),
      });
    },
  },
];
