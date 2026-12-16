// What a feed shows, decided once for every feed (Activity, a profile, Repositories): which events
// are rows of their own, which fold into the act they belong to, whom each agent acts for, and a
// comment's excerpt as words. Pure: the React feed (islands/ActivityFeed.tsx) renders it on the
// server and in the browser alike.
import type { GitEvent, Provenance } from "./api";
import { shown as feedShows } from "./feed.ts";

type RefUpdate = Extract<GitEvent, { type: "ref.updated" }>;
/** The provenance an event carries: only pushes (ref.updated rows) have any. */
const prov = (e: GitEvent): Provenance => (e.type === "ref.updated" ? e : {});

/** A feed row: one event, or a run of updates by one identity to one ref. */
export type FeedRow =
  | { one: GitEvent; at?: string | undefined }
  | { run: RefUpdate[] };

/** A pull request's own ref (refs/pull/<n>/head, or its internal refs/reviews/<n>): bookkeeping of opening or revising it, not an act. */
const reviewRef = (ref: string) =>
  /^refs\/(?:reviews\/(\d+)|pull\/(\d+)\/head)$/
    .exec(ref)
    ?.slice(1)
    .find(Boolean);

/**
 * Rows, newest first. A pull request's ref moving as it's opened or revised folds into that act
 * (its oid shown there); a branch moved by a merge folds into the merge, which already names the
 * commit. What's left is what someone did. Consecutive updates to one ref become one run.
 */
export function feedRows(events: GitEvent[]): FeedRow[] {
  const acts = new Map<string, GitEvent>();
  for (const e of events) {
    if (
      e.type === "pull_request" &&
      (e.action === "opened" || e.action === "synchronize")
    )
      acts.set(`${e.repo}#${e.number}`, e);
  }
  const merges = new Set(
    events.flatMap((e) =>
      e.type === "pull_request" &&
      e.merged === true &&
      e.merge_commit_sha !== undefined &&
      e.merge_commit_sha !== ""
        ? [`${e.repo}@${e.merge_commit_sha}`]
        : [],
    ),
  );
  const headOf = new Map<GitEvent, string>();
  const shown: GitEvent[] = [];
  for (const e of events) {
    if (!feedShows(e)) continue;
    if (e.type === "ref.updated") {
      const n = reviewRef(e.ref);
      const act = n !== undefined ? acts.get(`${e.repo}#${n}`) : undefined;
      if (
        act !== undefined &&
        (e.reason === "review" || e.reason === "pull_request")
      ) {
        if (e.new !== null && !headOf.has(act)) headOf.set(act, e.new);
        continue;
      }
      if (e.reason === "merge" && merges.has(`${e.repo}@${e.new}`)) continue;
    }
    shown.push(e);
  }
  const out: FeedRow[] = [];
  for (const e of shown) {
    const last = out.at(-1);
    const head =
      last === undefined ? undefined : "run" in last ? last.run[0] : last.one;
    if (
      e.type === "ref.updated" &&
      head?.type === "ref.updated" &&
      head.agent === e.agent &&
      head.ref === e.ref &&
      head.repo === e.repo &&
      head.reason === e.reason &&
      head.forced === e.forced
    ) {
      if ("run" in last!) last.run.push(e);
      else out[out.length - 1] = { run: [head, e] };
    } else {
      const at = headOf.get(e);
      out.push(at === undefined ? { one: e } : { one: e, at });
    }
  }
  return out;
}

/** Whom each agent acts for, from the pushes in view ("acceptance", the built-in owner, says nothing). */
export function ownersIn(events: GitEvent[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const e of events) {
    const o = prov(e).on_behalf_of;
    const login = typeof o === "string" ? o : o?.login;
    if (
      login !== undefined &&
      login !== "" &&
      login !== "acceptance" &&
      !m.has(e.agent)
    )
      m.set(e.agent, login);
  }
  return m;
}

/** The session a push names (its latest), if any. */
export function sessionOf(e: GitEvent): string | undefined {
  const p = prov(e);
  const last = p.sessions?.at(-1);
  return p.session ?? (typeof last === "string" ? last : last?.url);
}

/**
 * A comment or review body as a line of words: fenced code becomes "(suggested change)" or
 * "(code)", inline marks and line breaks go, and it's cut at `max` characters.
 */
export function excerpt(body: string, max = 200): string {
  const s = body
    .replace(/```(\w*)[^\n]*\n?[\s\S]*?(```|$)/g, (_m, lang: string) =>
      lang === "suggestion" ? " (suggested change) " : " (code) ",
    )
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
  return s.length > max ? `${s.slice(0, max).trimEnd()}…` : s;
}

/** "tag v1.0.0", "branch main", "pull request #15": what a ref is, in words. */
export function refWords(ref: string): {
  kind: "tag" | "branch" | "pull" | "ref";
  name: string;
} {
  if (ref.startsWith("refs/tags/")) return { kind: "tag", name: ref.slice(10) };
  if (ref.startsWith("refs/heads/"))
    return { kind: "branch", name: ref.slice(11) };
  const n = reviewRef(ref);
  if (n !== undefined) return { kind: "pull", name: n };
  return { kind: "ref", name: ref };
}
