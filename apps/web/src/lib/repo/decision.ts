// A decision file's page from repo's record (RecordClient.readRecordFile): the Conversation's file
// and decision facts mapped onto the DecisionPage the page already draws. Repo carries people as
// account ids, so the page names them in one directory batch first (decisionPeople, then people()).
// Who may decide is the gateway's rule, kept here: someone `for:` names (an administrator when it
// names nobody) who can push.

import type * as Record_ from "@githost/repo/record";
import type { DecisionAuthor, DecisionPage, Who } from "../record";
import { gap } from "../gaps";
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

/** The accounts a decision's page names: who asked, decided and gave feedback. */
export function decisionPeople(c: Record_.Conversation): number[] {
  const signed = [
    c.file.added,
    c.decision?.decided ?? null,
    c.decision?.feedback ?? null,
  ];
  return signed.flatMap((s) =>
    s === null || s.author.accountId === null ? [] : [s.author.accountId],
  );
}

/** A commit's author as the page names them: their login where the email names an account here. */
function whoOf(s: Record_.Signed, who: People): Who {
  const id = s.author.accountId;
  if (id === null)
    return {
      login: null,
      name: s.author.name,
      email: "",
      kind: "unknown",
      owner: null,
    };
  const u = who(id);
  return {
    login: u.login,
    name: s.author.name,
    email: "",
    kind: u.type === "Bot" ? "agent" : "user",
    owner: u.agent_owner?.login ?? null,
  };
}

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
    pushed_by: gap("decision-pusher", null),
  };
}

/** The page's decision, or null when the file isn't a decision file. */
export function decisionPageOf(
  c: Record_.Conversation,
  who: People,
  viewer: DecisionViewer,
): DecisionPage | null {
  const f = c.file;
  const facts = c.decision;
  if (f.kind !== "decision" || facts === null) return null;
  // An empty `decided:` is open, as repo's index reads it.
  const value = first(f.front["decided"])?.trim();
  const decided = value === undefined || value === "" ? null : value;
  const forWhom = strings(f.front["for"]);
  const me = viewer.login?.toLowerCase();
  const asked =
    forWhom.length === 0
      ? viewer.admin
      : me !== undefined &&
        forWhom.some((x) => x.replace(/^@/, "").toLowerCase() === me);
  const by = facts.decided;
  const at = f.changed ?? f.added;
  return {
    path: f.path,
    project: f.project,
    title: f.title,
    options: strings(f.front["options"]),
    recommend: first(f.front["recommend"]) ?? null,
    for: forWhom,
    decided,
    reported: first(f.front["reported"]) === "true",
    updated: iso(at === null ? Date.now() : at.at),
    decided_by:
      decided !== null && by !== null
        ? {
            sha: by.sha,
            at: iso(by.at),
            author: whoOf(by, who),
            pusher: gap("decision-pusher", null),
          }
        : null,
    known: decided === null || facts.known,
    asked_by: authorOf(f.added, who),
    // Feedback waits on the asker while the decision is open.
    feedback: decided === null ? authorOf(facts.feedback, who) : null,
    oid: facts.oid ?? "",
    body: f.body,
    body_truncated: f.bodyTruncated,
    built_from: null,
    viewer: {
      can_decide: asked && viewer.push,
      reason: !asked ? "not_asked" : !viewer.push ? "no_write" : null,
    },
  };
}
