// What's ready for the caller (ours; docs/api/v3.md, "What's ready for you"): what's asked of them
// (a review, a key, an assignment, a mention), the newest few of each kind in each repository, for
// Home and for any client. The Inbox keeps them (its `GET /ready`) and answers ids; whoever shows them
// asks each repository's owner first whether the caller reads it, and shows nothing it can't say
// that for. The api route and the web's Home both answer through this one function, so the check
// is made in one place.
//
// It reads nothing as read, and says neither how many there are nor how old they are: it's an
// offer, not a list to clear. A Tenant that doesn't answer fails the read, so a failure never looks
// like nothing asked.

import { subjectLinks } from "@githost/github-shapes/notifications";
import {
  ready as inboxReady,
  type AskKind,
  type ReadyEntry,
} from "@githost/repo/inbox";
import type { Reach } from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { namesOf, signedIn } from "./names.ts";

/** The owners whose Tenants one read asks: entries from more are left out, and `more` says so. */
export const MAX_OWNERS = 7;

/** Its subrequests at most: the Inbox (1), the directory batch (1), one Tenant per owner. */
export const BOUNDS = { readyForYou: 2 + MAX_OWNERS } as const;

/**
 * The caller's role on each of `repos` in one Tenant, as the caller's front may ask it (a `reach`
 * service claim on the caller's seal): only their own, and only where they read.
 */
export type RolesPort = (
  tenantId: number,
  body: Reach.RolesBody,
) => Promise<Reach.RolesAnswer>;

export interface ReadyItem {
  readonly kind: AskKind;
  readonly repository: {
    readonly full_name: string;
    readonly html_url: string;
  };
  readonly subject: {
    readonly type: string;
    readonly number: number | null;
    readonly path: string | null;
    readonly title: string;
    readonly html_url: string;
  };
  /** Who asked, when that's known. */
  readonly asked_by: { readonly login: string; readonly type: string } | null;
  /** The opening words of what was asked, and whether it went on. */
  readonly words: { readonly text: string; readonly more: boolean } | null;
  /** The issue a pull request closes, in the same repository. */
  readonly for_issue: {
    readonly number: number;
    readonly html_url: string;
  } | null;
  /** There are more of this kind in this repository than the answer holds. */
  readonly alike: boolean;
}

export interface ReadyShape {
  readonly as_of: string;
  readonly items: readonly ReadyItem[];
  /** Asks in repositories of more owners than one read asks about were left out. */
  readonly more: boolean;
  /** What the caller's token or grant keeps from it; absent when nothing is. */
  readonly withheld?: readonly string[];
}

/**
 * `GET /user/ready` (ours). Calls: the Inbox's ready (1), the directory batch of names and Tenants
 * (1, none when nothing's asked), and one `roles` per owner, at most MAX_OWNERS, at once.
 */
export async function readyForYou(
  deps: Deps,
  roles: RolesPort,
): Promise<ReadyShape> {
  const viewer = signedIn(deps).accountId;
  const answer = await inboxReady(deps.inbox, { accountId: viewer });
  const withheld =
    answer.withheld === undefined ? {} : { withheld: answer.withheld };
  const asOf = new Date(answer.asOf).toISOString();
  if (answer.entries.length === 0)
    return { as_of: asOf, items: [], more: false, ...withheld };

  const names = await namesOf(
    deps,
    answer.entries.map((e) => e.repoId),
    answer.entries.flatMap((e) => (e.askedBy === null ? [] : [e.askedBy])),
    true,
  );
  // The owners in the order their newest ask came, the first MAX_OWNERS asked.
  const byTenant = new Map<number, number[]>();
  for (const e of answer.entries) {
    const t = names.tenants.get(e.repoId);
    if (t === undefined) continue;
    const repos = byTenant.get(t) ?? [];
    if (!repos.includes(e.repoId)) repos.push(e.repoId);
    byTenant.set(t, repos);
  }
  const asked = [...byTenant].slice(0, MAX_OWNERS);
  const answers = await Promise.all(
    asked.map(([tenantId, repos]) =>
      roles(tenantId, { repos, accounts: [viewer] }),
    ),
  );
  const readable = new Set(
    answers.flatMap((a) =>
      a.roles.filter((r) => r.accountId === viewer).map((r) => r.repoId),
    ),
  );
  const inAsked = new Set(asked.flatMap(([, repos]) => repos));
  const items = answer.entries.flatMap((e) => {
    const d = names.repos.get(e.repoId);
    if (d === undefined || !readable.has(e.repoId)) return [];
    return [itemOf(deps.origin, d.owner + "/" + d.name, e, names.accounts)];
  });
  return {
    as_of: asOf,
    items,
    more: answer.entries.some(
      (e) => names.tenants.has(e.repoId) && !inAsked.has(e.repoId),
    ),
    ...withheld,
  };
}

function itemOf(
  origin: string,
  fullName: string,
  e: ReadyEntry,
  accounts: Awaited<ReturnType<typeof namesOf>>["accounts"],
): ReadyItem {
  const repoUrl = origin + "/" + fullName;
  const by = e.askedBy === null ? undefined : accounts.get(e.askedBy);
  return {
    kind: e.kind,
    repository: { full_name: fullName, html_url: repoUrl },
    subject: {
      type: e.subject.type,
      number: e.subject.number ?? null,
      path: e.subject.path ?? null,
      title: e.subject.title,
      html_url: subjectLinks(
        origin,
        fullName,
        e.subject.type,
        e.subject.url,
        e.subject.number,
      ).html_url,
    },
    asked_by: by === undefined ? null : { login: by.login, type: by.type },
    words: e.words,
    for_issue:
      e.for === null
        ? null
        : {
            number: e.for.issue,
            html_url: repoUrl + "/issues/" + String(e.for.issue),
          },
    alike: e.alike,
  };
}
