// A decision file's page from repo's record (RecordClient.readRecordFile): the Conversation's file
// and decision facts mapped onto the DecisionPage the page already draws. Repo carries people as
// account ids, so the page names them in one directory batch first (decisionPeople, then people()).
// Who may decide is the gateway's rule, kept here: someone `for:` names (an administrator when it
// names nobody) who can push.

import type * as Record_ from "@githost/repo/record";
import type {
  Decision,
  DecisionAuthor,
  DecisionPage,
  Heard,
  Who,
} from "../record";
import type { People } from "./collab";

/** The viewer as the rule reads them: their login (undefined signed out), admin, and push. */
export interface DecisionViewer {
  readonly login: string | undefined;
  readonly admin: boolean;
  readonly push: boolean;
}

/** A value where one belongs reads a list as its first item. */
const first = (v: string | readonly string[] | undefined): string | undefined =>
  typeof v === "string" ? v : v?.[0];
const strings = (v: string | readonly string[] | undefined): string[] =>
  v === undefined ? [] : typeof v === "string" ? [v] : [...v];
const iso = (ms: number): string => new Date(ms).toISOString();

/** The accounts a decision's page names: who asked, decided and gave feedback, was told and replied. */
export function decisionPeople(
  c: Pick<Record_.Conversation, "file" | "decision" | "after">,
): number[] {
  const signed = [
    c.file.added,
    c.decision?.decided ?? null,
    c.decision?.feedback ?? null,
  ];
  const pusher = c.decision?.decided?.pushedBy?.accountId;
  return [
    ...signed.flatMap((s) =>
      s === null || s.author.accountId === null ? [] : [s.author.accountId],
    ),
    ...(pusher === undefined ? [] : [pusher]),
    ...(c.after?.told ?? []).flatMap((t) =>
      t.byId === null ? [t.accountId] : [t.accountId, t.byId],
    ),
    ...(c.after?.replies ?? []).map((r) => r.accountId),
  ];
}

/** The other repositories an answer was passed on to, by lowercase name: at most `limit`. */
export const reposElsewhere = (
  after: Record_.Conversation["after"],
  limit: number,
): string[] =>
  [
    ...new Set(
      (after?.told ?? []).flatMap((t) =>
        t.repo === null ? [] : [t.repo.toLowerCase()],
      ),
    ),
  ].slice(0, limit);

/**
 * What followed an answer, an entry for each account: in the order they first heard, or replied.
 * `reads`: of reposElsewhere, those the viewer reads. Of work in any other, the page says only that
 * it's there: its name, and why the answer reaches it, are for its readers.
 */
export function heardOf(
  after: Record_.Conversation["after"],
  who: People,
  reads: ReadonlySet<string>,
) {
  const person = (id: number): Pick<Heard, "login" | "kind"> => {
    const u = who(id);
    return { login: u.login, kind: u.type === "Bot" ? "agent" : "user" };
  };
  const out = new Map<number, Heard>();
  const entry = (id: number): Heard => {
    const e = out.get(id) ?? { ...person(id), told: [], replies: [] };
    out.set(id, e);
    return e;
  };
  for (const t of after?.told ?? []) {
    const unseen = t.repo !== null && !reads.has(t.repo.toLowerCase());
    entry(t.accountId).told.push({
      at: t.at,
      work: t.work,
      elsewhere:
        t.repo === null || t.number === null || unseen
          ? null
          : { repo: t.repo, number: t.number },
      by: t.byId === null ? null : person(t.byId),
      why: unseen ? null : t.why,
      unseen,
      reached: t.reached,
    });
  }
  for (const r of after?.replies ?? [])
    entry(r.accountId).replies.push({ at: r.at, text: r.text });
  return [...out.values()];
}

/** A commit's author as a page names them: their login where the email names an account here. */
export function recordWhoOf(w: Record_.Who, who: People): Who {
  const id = w.accountId;
  if (id === null)
    return {
      login: null,
      name: w.name,
      email: "",
      kind: "unknown",
      owner: null,
    };
  const u = who(id);
  return {
    login: u.login,
    name: w.name,
    email: "",
    kind: u.type === "Bot" ? "agent" : "user",
    owner: u.agent_owner?.login ?? null,
  };
}

const whoOf = (s: Record_.Signed, who: People): Who =>
  recordWhoOf(s.author, who);

function authorOf(
  s: Record_.Signed | null,
  who: People,
): DecisionAuthor | null {
  if (s === null) return null;
  const w = whoOf(s, who);
  return {
    login: w.login,
    name: w.name,
    at: iso(s.at),
    // Who pushed an ask or feedback isn't kept: only the deciding commit's pusher is (Decided).
    pushed_by: null,
  };
}

/** The deciding commit's pusher as the page names them; when the push was isn't kept (null). */
function pusherOf(u: ReturnType<People>): {
  login: string;
  kind: string;
  at: string | null;
} {
  return {
    login: u.login,
    kind: u.type === "Bot" ? "agent" : "user",
    at: null,
  };
}

/** A decision file as pages list it: its front matter read, and its facts' people named. */
export function decisionOf(
  f: Record_.File,
  facts: Record_.DecisionFacts,
  who: People,
): Decision {
  // An empty `decided:` is open, as repo's index reads it.
  const value = first(f.front["decided"])?.trim();
  const decided = value === undefined || value === "" ? null : value;
  const by = facts.decided;
  const at = f.changed ?? f.added;
  return {
    path: f.path,
    project: f.project,
    title: f.title,
    options: strings(f.front["options"]),
    recommend: first(f.front["recommend"]) ?? null,
    for: strings(f.front["for"]),
    decided,
    reported: first(f.front["reported"]) === "true",
    updated: at === null ? null : iso(at.at),
    decided_by:
      decided !== null && by !== null
        ? {
            sha: by.sha,
            at: iso(by.at),
            author: whoOf(by, who),
            // Who pushed the deciding commit here (its first push); null when none was recorded.
            pusher:
              by.pushedBy === null
                ? null
                : pusherOf(who(by.pushedBy.accountId)),
            app: by.app,
          }
        : null,
    known: decided === null || facts.known,
    asked_by: authorOf(f.added, who),
    // Feedback waits on the asker while the decision is open.
    feedback: decided === null ? authorOf(facts.feedback, who) : null,
  };
}

/** The page's decision, or null when the file isn't a decision file. */
export function decisionPageOf(
  c: Record_.Conversation,
  who: People,
  viewer: DecisionViewer,
  reads: ReadonlySet<string>,
): DecisionPage | null {
  const f = c.file;
  const facts = c.decision;
  if (f.kind !== "decision" || facts === null) return null;
  const d = decisionOf(f, facts, who);
  const me = viewer.login?.toLowerCase();
  // A decision file may name an agent bare (`critic`) or by its login (`owner/critic`), as issue
  // files name assignees: an agent viewer is asked by either.
  const named = (x: string) => {
    const n = x.replace(/^@/, "").toLowerCase();
    return (
      n === me || (me !== undefined && !n.includes("/") && me.endsWith(`/${n}`))
    );
  };
  const asked =
    d.for.length === 0 ? viewer.admin : me !== undefined && d.for.some(named);
  return {
    ...d,
    oid: facts.oid ?? "",
    body: f.body,
    body_truncated: f.bodyTruncated,
    built_from: null,
    assumed_by: first(f.front["assumed_by"])?.replace(/^@/, "") ?? null,
    because: d.decided === null ? null : (first(f.front["because"]) ?? null),
    heard: d.decided === null ? [] : heardOf(c.after, who, reads),
    viewer: {
      can_decide: asked && viewer.push,
      reason: !asked ? "not_asked" : !viewer.push ? "no_write" : null,
    },
  };
}
