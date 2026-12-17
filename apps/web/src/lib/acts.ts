// A session's acts: the agent's activity feed read as what this session did, for the session page
// and its Transcript island. The transcript itself, and where an act falls in it, is ./transcript.

import type { GitEvent } from "./api";
import { sessionOf, refWords } from "./feedrows";
import { commitPath, issuePath, pullPath } from "./format";
import { saidOf } from "./said";
import { ownAct, type Act } from "./transcript";

/** An event of the agent's as an act of this session's, or null when it isn't one to show. */
export function actOf(
  e: GitEvent,
): (Act & { key: string; session: string | null }) | null {
  const key = `e${String(e.id)}`;
  if (e.type === "ref.updated") {
    // A deletion; or a commit since taken back, which the reader isn't told.
    if (e.new === null || /^0+$/.test(e.new)) return null;
    const r = refWords(e.ref);
    // A pull request's head, and refs that are the machine talking to itself (land.ts's
    // refs/land/*): only branches and tags are work a person reads (program#393).
    if (r.kind === "pull" || r.kind === "ref") return null;
    const s = sessionOf(e) ?? null;
    return {
      key,
      session: s,
      at: e.at,
      verb: r.kind === "tag" ? "tagged" : "pushed to",
      what: `${r.name} in ${e.repo}`,
      href: commitPath(e.repo, e.new),
      code: e.new.slice(0, 7),
      icon: "git-commit",
    };
  }
  const where = `${e.repo}#${e.number}`;
  const href = e.pull
    ? pullPath(e.repo, e.number)
    : issuePath(e.repo, e.number);
  if (e.type === "issue_comment")
    return {
      key,
      session: null,
      at: e.at,
      verb: "commented on",
      what: where,
      href,
      icon: "comment",
      said: saidOf(e.body),
    };
  if (e.type === "pull_request_review")
    return {
      key,
      session: null,
      at: e.at,
      verb:
        e.state === "APPROVED"
          ? "approved"
          : e.state === "CHANGES_REQUESTED"
            ? "requested changes on"
            : "reviewed",
      what: where,
      href,
      icon: "check-circle",
      said: saidOf(e.body),
    };
  if (e.type === "pull_request_review_comment")
    return {
      key,
      session: null,
      at: e.at,
      verb: "commented on",
      what: where,
      href,
      icon: "comment",
      said: saidOf(e.body),
    };
  const verb =
    e.merged === true
      ? "merged"
      : e.action === "opened"
        ? "opened"
        : e.action === "closed"
          ? "closed"
          : e.action === "reopened"
            ? "reopened"
            : null;
  if (verb === null) return null;
  return {
    key,
    session: null,
    at: e.at,
    verb,
    what: where,
    href,
    icon: e.merged === true ? "git-merge" : "git-pull-request",
  };
}

/**
 * The agent's acts that came from this session (`ownAct`), in time order.
 */
export function sessionActs(
  events: GitEvent[],
  s: { id: string; start: number; end: number | null; url: string },
): (Act & { key: string })[] {
  const out: (Act & { key: string })[] = [];
  for (const e of events) {
    const a = actOf(e);
    if (a === null) continue;
    if (!ownAct(e.at, a.session, s)) continue;
    out.push(a);
  }
  return out.sort((x, y) => x.at - y.at);
}
