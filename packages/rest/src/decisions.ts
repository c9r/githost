// Decisions and delegation on REST v3 (main's api/decisions.ts, docs/api/record.md "Delegation"):
// `/repos/:owner/:repo/decisions[/:id]`, a githost extension. Who may read, ask or act is the Repo
// object's decision on the caller's seal (decisions-http.ts: can(issues:read) to read,
// can(issues:write) to ask or act, can(pulls:merge) on the base to approve a merge); here the
// logins GitHub's clients send become account ids, and the answer's ids become GitHub's simple
// users, each in one directory read.

import { repoAndLogins, type DirectoryRepo } from "@githost/directory/read";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { iso } from "@githost/github-shapes/time";
import * as DecisionsClient from "@githost/repo/decisions-client";
import {
  decisionRepos as inboxDecisionRepos,
  decisions as inboxDecisions,
} from "@githost/repo/inbox";
import { readable as readReadable } from "@githost/repo/reads";
import type * as Decisions from "@githost/repo/decisions";
import type { Deps } from "./deps.ts";
import { invalid, type Body } from "./body.ts";
import { namesOf, notFound, signedIn, writeNames } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listDecisions: 3,
  getDecision: 3,
  askDecision: 3,
  actOnDecision: 3,
  userDecisions: 3,
} as const;

/** Repositories with open decisions asked of one caller that one answer looks in (main's MAX_DECISION_REPOS). */
const MAX_DECISION_REPOS = 100;

const KINDS: readonly Decisions.Kind[] = ["review", "merge", "run_approval"];
const ACTS: readonly Decisions.Act[] = [
  "approve",
  "feedback",
  "delegate",
  "take_back",
];
const STATES = ["open", "closed", "all"] as const;
/** A login, at most (main's str(…, 100)). */
const MAX_LOGIN = 100;
/** A question or a note, at most (main's str(…, 2000)). */
const MAX_TEXT = 2000;

/** A string field of at most `max` characters; null when absent or null (main's str). */
function str(b: Body, field: string, max: number): string | null {
  const v = b[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.length > max)
    throw invalid(
      `${field} must be a string of at most ${String(max)} characters`,
    );
  return v;
}

/** Every account id a decision names, for one directory read of their logins. */
function idsOf(d: Decisions.Read): number[] {
  const actor = (a: Decisions.Read["askedBy"] | null): number[] =>
    a === null ? [] : [a.accountId];
  const delegate =
    d.viewer !== null && d.viewer.delegate.allowed
      ? [
          ...d.viewer.delegate.suggested,
          ...(d.viewer.delegate.asker === null
            ? []
            : [d.viewer.delegate.asker]),
        ]
      : [];
  return [
    ...actor(d.askedBy),
    d.askedOf,
    d.holder,
    ...d.chain.flatMap((h) => [h.from, h.to]),
    ...actor(d.decidedBy),
    ...actor(d.author),
    ...delegate,
  ];
}

interface Shaping {
  readonly origin: string;
  readonly base: string;
  readonly people: (id: number) => Account;
}

async function shaping(
  deps: Deps,
  repo: DirectoryRepo,
  decisions: readonly Decisions.Read[],
): Promise<Shaping> {
  const names = await namesOf(deps, [], decisions.flatMap(idsOf));
  return {
    origin: deps.origin,
    base:
      deps.origin +
      "/api/v3/repos/" +
      encodeURIComponent(repo.owner) +
      "/" +
      encodeURIComponent(repo.name),
    people: (id) =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
}

/** A decision as main's REST showed it: users as GitHub's simple users, times as ISO 8601. */
function decisionShape(s: Shaping, d: Decisions.Read) {
  const who = (id: number | null) =>
    id === null ? null : simpleUser(s.origin, s.people(id));
  const subject =
    d.kind === "run_approval"
      ? {
          type: "WorkflowRun",
          id: d.subject,
          url: `${s.base}/actions/runs/${String(d.subject)}`,
        }
      : {
          type: "PullRequest",
          number: d.subject,
          title: d.title,
          url: `${s.base}/pulls/${String(d.subject)}`,
        };
  const viewer =
    d.viewer === null
      ? undefined
      : {
          approve: d.viewer.approve,
          feedback: d.viewer.feedback,
          delegate: d.viewer.delegate.allowed
            ? {
                allowed: true,
                suggested: d.viewer.delegate.suggested.map(who),
                asker: who(d.viewer.delegate.asker),
              }
            : d.viewer.delegate,
          take_back: d.viewer.takeBack,
        };
  return {
    id: d.id,
    url: `${s.base}/decisions/${String(d.id)}`,
    kind: d.kind,
    subject,
    // A full ref, as GitHub names one (docs/api/decisions.md); the Repo keeps the branch.
    ref:
      d.ref === null || d.ref.startsWith("refs/")
        ? d.ref
        : "refs/heads/" + d.ref,
    question: d.question,
    state: d.state,
    asked_by: who(d.askedBy.accountId),
    asked_of: who(d.askedOf),
    holder: who(d.holder),
    chain: d.chain.map((h) => ({
      from: who(h.from),
      to: who(h.to),
      note: h.note,
      at: iso(h.at),
    })),
    delegated_by: d.chain.map((h) => who(h.from)),
    decided_by: who(d.decidedBy?.accountId ?? null),
    decided_at: d.decidedAt === null ? null : iso(d.decidedAt),
    note: d.note,
    counts: d.counts,
    author:
      d.author === null ? null : { login: s.people(d.author.accountId).login },
    created_at: iso(d.createdAt),
    updated_at: iso(d.updatedAt),
    ...(viewer === undefined ? {} : { viewer }),
  };
}

/** The repository and the account ids of `logins`; 404 for no repository, 422 for an unknown login. */
async function repoAnd(
  deps: Deps,
  owner: string,
  name: string,
  logins: readonly string[],
): Promise<{
  readonly repo: DirectoryRepo;
  readonly ids: Map<string, number>;
}> {
  const found = await repoAndLogins(deps.directory, owner, name, logins);
  if (found.repo === undefined) throw notFound();
  const ids = new Map<string, number>();
  for (const l of logins) {
    const k = l.toLowerCase();
    const id = found.accounts.get(k)?.id ?? found.agents.get(k)?.id;
    if (id === undefined) throw invalid(`no such account: ${l}`);
    ids.set(k, id);
  }
  return { repo: found.repo, ids };
}

/**
 * `GET /repos/:owner/:repo/decisions?state=&kind=&for=&subject=&page=&per_page=`: `for` a login
 * or `@me`. The page and its total (x-total-count). Calls: the directory (the repository and a
 * `for` login, 1), the Repo's GET /decisions (1), the directory's logins (1): 3.
 */
export async function listDecisions(
  deps: Deps,
  owner: string,
  name: string,
  q: URLSearchParams,
) {
  const param = (k: string): string | undefined => {
    const v = q.get(k);
    return v === null || v === "" ? undefined : v;
  };
  const state = q.get("state") ?? "open";
  if (!(STATES as readonly string[]).includes(state))
    throw invalid("state must be open, closed or all");
  const kind = param("kind");
  if (kind !== undefined && !(KINDS as readonly string[]).includes(kind))
    throw invalid(`kind must be one of ${KINDS.join(", ")}`);
  const f = param("for");
  if (f !== undefined && f.length > MAX_LOGIN)
    throw invalid(`for must be at most ${String(MAX_LOGIN)} characters`);
  const me = f === "@me";
  if (me) signedIn(deps);
  const s = param("subject");
  const subject = s === undefined ? undefined : Number(s);
  if (subject !== undefined && (!Number.isSafeInteger(subject) || subject < 1))
    throw invalid("subject must be an issue or pull request number");
  const n = Number(q.get("page") ?? 1);
  const page = Number.isNaN(n) ? 1 : Math.max(1, Math.floor(n));
  const pp = Number(q.get("per_page") ?? 30);
  const perPage = Number.isNaN(pp)
    ? 30
    : Math.min(100, Math.max(1, Math.floor(pp)));
  const { repo, ids } = await repoAnd(
    deps,
    owner,
    name,
    f === undefined || me ? [] : [f],
  );
  const out = await DecisionsClient.listDecisions(deps.collab, repo.id, {
    state: state as (typeof STATES)[number],
    holder: me ? "me" : f === undefined ? undefined : ids.get(f.toLowerCase()),
    kind: kind as Decisions.Kind | undefined,
    subject,
    page,
    perPage,
  });
  const s2 = await shaping(deps, repo, out.items);
  return {
    items: out.items.map((d) => decisionShape(s2, d)),
    total: out.total,
  };
}

/** `GET /repos/:owner/:repo/decisions/:id`. Calls: the directory, the Repo, the directory: 3. */
export async function getDecision(
  deps: Deps,
  owner: string,
  name: string,
  id: number,
) {
  const { repo } = await repoAnd(deps, owner, name, []);
  const d = await DecisionsClient.readDecision(deps.collab, repo.id, id);
  return decisionShape(await shaping(deps, repo, [d]), d);
}

/**
 * `POST /repos/:owner/:repo/decisions {kind: merge, subject, asked_of, question?}`: a
 * decision asked as the caller. 401 for anonymous; 422 for a malformed ask or an unknown login.
 * Calls: the directory (the repository and asked_of, 1), the Repo's POST /decisions (1), the
 * directory's logins (1): 3.
 */
export async function askDecision(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  signedIn(deps);
  const kind = b["kind"];
  if (kind !== "merge")
    throw invalid(
      "kind must be merge (reviews and run approvals are asked by their own flows)",
    );
  const subject = Number(b["subject"]);
  if (!Number.isSafeInteger(subject) || subject < 1)
    throw invalid("subject must be an issue or pull request number");
  const askedOf = str(b, "asked_of", MAX_LOGIN);
  if (askedOf === null) throw invalid("asked_of is required");
  const asked = str(b, "question", MAX_TEXT);
  const question = asked === null || asked === "" ? null : asked;
  const { repo, ids } = await repoAnd(deps, owner, name, [askedOf]);
  const d = await DecisionsClient.askDecision(deps.collab, repo.id, {
    kind,
    subject,
    askedOf: ids.get(askedOf.toLowerCase()) ?? 0,
    question,
  });
  return decisionShape(await shaping(deps, repo, [d]), d);
}

/**
 * `POST /repos/:owner/:repo/decisions/:id {action, to?, note?}`: approve, feedback, delegate (to a
 * login, or "asker") or take_back, as the caller. 401 for anonymous; 422 for a malformed act.
 * Calls: the directory (the repository, `to` and whom the note names, 1), the Repo's POST /decisions/:id (1), the
 * directory's logins (1): 3.
 */
export async function actOnDecision(
  deps: Deps,
  owner: string,
  name: string,
  id: number,
  b: Body,
) {
  signedIn(deps);
  const action = b["action"];
  if (
    typeof action !== "string" ||
    !(ACTS as readonly string[]).includes(action)
  )
    throw invalid(`action must be one of ${ACTS.join(", ")}`);
  // "@asker" is the documented spelling of "let the asker decide"; "asker" is taken too.
  const named = str(b, "to", MAX_LOGIN);
  const to = named === "@asker" ? "asker" : named;
  const note = str(b, "note", MAX_TEXT);
  const login = to === null || to === "asker" ? null : to;
  // A note that answers a review is the review's body, so it tells whom it names.
  const said =
    note !== null && (action === "approve" || action === "feedback")
      ? note
      : undefined;
  const { repo, ids, mentionsIn } = await writeNames(
    deps,
    owner,
    name,
    login === null ? [] : [login],
    [said],
  );
  const d = await DecisionsClient.actOnDecision(deps.collab, repo.id, id, {
    action: action as Decisions.Act,
    to:
      to === null
        ? undefined
        : to === "asker"
          ? "asker"
          : (ids.get(to.toLowerCase()) ?? 0),
    note,
    ...mentionsIn(said),
  });
  return decisionShape(await shaping(deps, repo, [d]), d);
}

/** Where a held decision is decided, from its card's subject: the pull request, issue or run, or the repository. */
function subjectPath(subject: unknown): string {
  if (typeof subject !== "object" || subject === null) return "";
  const kind: unknown = Reflect.get(subject, "kind");
  const number: unknown = Reflect.get(subject, "number");
  if (typeof number !== "number" || !Number.isSafeInteger(number)) return "";
  if (kind === "pull") return "/pull/" + String(number);
  if (kind === "issue") return "/issues/" + String(number);
  if (kind === "run") return "/actions/runs/" + String(number);
  return "";
}

/**
 * `GET /api/user/decisions?state=open&per_page=&page=` (main's api/user-decisions.ts): the open
 * decisions asked of the caller, oldest asked first, in repositories they read now. Readability is
 * decided at this read, not when the decision was fed: the Inbox names the repositories holding
 * them (at most MAX_DECISION_REPOS; past that `incomplete_results`), repo's readable read keeps
 * those the caller reads with their current names, and only those are listed. So a repository
 * they lost, or that was deleted, shows nothing, and a renamed one shows its new name. A narrowed
 * token sees only its repositories (the Inbox's scope). 401 for anonymous.
 * Calls: the Inbox's repositories (1), repo's readable (1), the Inbox's page (1): 3.
 */
export async function userDecisions(deps: Deps, q: URLSearchParams) {
  const me = { accountId: signedIn(deps).accountId };
  const state = q.get("state") ?? "open";
  if (state !== "open")
    throw invalid(
      "state must be open: only open decisions are asked of anyone",
    );
  const pp = Number(q.get("per_page") ?? 30);
  const perPage = Number.isNaN(pp)
    ? 30
    : Math.min(100, Math.max(1, Math.floor(pp)));
  const n = Number(q.get("page") ?? 1);
  const page = Number.isNaN(n) ? 1 : Math.max(1, Math.floor(n));
  const asked = await inboxDecisionRepos(deps.inbox, me, MAX_DECISION_REPOS);
  const none = { items: [], total: 0, incomplete_results: asked.more };
  if (asked.repoIds.length === 0) return none;
  const found = await readReadable(deps.reads, {
    names: [],
    ids: [...asked.repoIds],
  });
  const names = new Map<number, string>();
  for (const f of found.found)
    names.set(f.repo.repoId, f.repo.ownerLogin + "/" + f.repo.name);
  // An empty list asks the Inbox for every repository: none readable is none listed.
  if (names.size === 0) return none;
  const got = await inboxDecisions(deps.inbox, me, {
    repoIds: [...names.keys()],
    cursor: String((page - 1) * perPage),
    limit: perPage,
  });
  const items = got.decisions.flatMap((d) => {
    const full = names.get(d.repoId);
    if (full === undefined || !d.open) return [];
    const where = subjectPath(d.card["subject"]);
    return [
      {
        ...d.card,
        repo: full,
        path: d.path,
        page:
          deps.origin +
          "/" +
          full.split("/").map(encodeURIComponent).join("/") +
          where,
      },
    ];
  });
  return { items, total: got.total, incomplete_results: asked.more };
}
