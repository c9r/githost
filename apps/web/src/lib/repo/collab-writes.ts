// The shared conversation forms' writes (lib/collab-forms.ts IssueWrites) on repo's issues client,
// with the viewer's seal. A write resolves the people it names (assignees, a body's @mentions) to
// account ids in one directory batch, then makes one call to repo: at most 2 subrequests for each
// write. Close or reopen with a comment makes two writes, so 4. A body's mentions are capped by
// rest's candidates (MAX_MENTIONS, MAX_SLASHED), and assignees at repo's 10, so a lookup never
// passes the directory's MAX_LOOKUP.

import { MAX_LOOKUP } from "@githost/directory/read";
import { candidates } from "@githost/rest/bodies";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Issues from "@githost/repo/issues";
import * as PullsClient from "@githost/repo/pulls-client";
import type * as Pulls from "@githost/repo/pulls";
import type {
  IssueUpdate,
  IssueWrites,
  ReactTarget,
  TitledIssue,
} from "../collab-forms";
import * as ReadsClient from "@githost/repo/reads";
import type { Services } from "../services/request";
import { accountIds, onRepo } from "./collab";
import { namedIn } from "../mentions";
import { mentionIds } from "../reach";

/** Issues read to find those titled with some words: a body's matches come too, and are dropped. */
const TITLED_READ = 30;

/** Repo's cap on one issue's assignees (GitHub's). */
const MAX_ASSIGNEES = 10;

const refused = (message: string): HttpError =>
  new HttpError({ status: 422, type: "contract", message });

/** Logins nobody goes by, in words: an agent's is its owner's and its own (`ada/builder-1`). */
export function noOne(logins: readonly string[]): string {
  const bare = logins.some((l) => !l.includes("/"));
  return `No one goes by ${logins.join(", ")}${bare ? ". Name an agent as owner/name, as on its page" : ""}`;
}

/** A positive integer from a form's id, or a 422. */
function idOf(raw: string, what: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw refused(`Unknown ${what}.`);
  return n;
}

/**
 * Whom `texts` mention together, as Repo's writes take it: people and agents as ids in one directory
 * batch (none asked when they name no one), and the owner's teams by slug, whose members Repo finds.
 */
export async function mentionsOf(
  s: Services,
  full: string,
  texts: readonly (string | undefined)[],
): Promise<{
  readonly mentions: readonly number[];
  readonly mentionedTeams: readonly string[];
}> {
  const named = namedIn(full, texts);
  const logins = named.logins.slice(0, MAX_LOOKUP);
  const found =
    logins.length === 0
      ? new Map<string, number>()
      : await accountIds(s, logins);
  const asked = new Set([...found.keys()].map((l) => l.toLowerCase()));
  const owner = full.slice(0, full.indexOf("/")).toLowerCase();
  return {
    mentions: [...new Set(found.values())],
    // `@owner/name` found as the owner's agent names the agent, not a team.
    mentionedTeams: named.teams.filter((t) => !asked.has(owner + "/" + t)),
  };
}

export function repoIssueWrites(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  number: number,
): IssueWrites {
  return {
    async comment(body) {
      // The mentions as account ids, in one directory read; the Repo judges how each hears it
      // from who wrote it (issues-reach.ts).
      const { logins, teams } = candidates(body, repo.full);
      const found =
        logins.length === 0
          ? new Map<string, number>()
          : await accountIds(s, logins);
      const ids = mentionIds(logins, found);
      const c = await onRepo(s, "repo comment", (a) =>
        IssuesClient.commentOn(a, repo.repoId, number, {
          body,
          mentions: ids,
          mentionedTeams: teams,
        }),
      );
      return { id: c.commentId };
    },
    async update(u: IssueUpdate) {
      // Each person once, then the cap.
      const logins = [
        ...new Map(
          (u.assignees ?? []).map((l) => [l.toLowerCase(), l]),
        ).values(),
      ];
      if (logins.length > MAX_ASSIGNEES)
        throw refused(`At most ${MAX_ASSIGNEES} people can be assigned`);
      const { logins: named, teams } = candidates(u.body ?? "", repo.full);
      const asked = [...new Set([...logins, ...named])];
      const ids =
        asked.length === 0
          ? new Map<string, number>()
          : await accountIds(s, asked);
      const missing = logins.filter((l) => !ids.has(l.toLowerCase()));
      if (missing.length > 0) throw refused(noOne(missing));
      const mentioned = named.flatMap((l) => ids.get(l.toLowerCase()) ?? []);
      const patch: Issues.Patch & IssuesClient.Mentions = {
        ...(u.title === undefined
          ? {}
          : { title: u.title, titleWas: u.title_was }),
        ...(u.body === undefined
          ? {}
          : {
              body: u.body,
              bodyWas: u.body_was,
              mentions: mentioned,
              mentionedTeams: teams,
            }),
        ...(u.state === undefined ? {} : { state: u.state }),
        ...(u.state_reason === undefined
          ? {}
          : { stateReason: u.state_reason }),
        ...(u.labels === undefined ? {} : { labels: u.labels }),
        ...(u.assignees === undefined
          ? {}
          : {
              assignees: logins.flatMap((l) => ids.get(l.toLowerCase()) ?? []),
            }),
        ...(u.milestone === undefined ? {} : { milestone: u.milestone }),
        ...(u.type === undefined ? {} : { type: u.type }),
      };
      await onRepo(s, "repo issue edit", (a) =>
        IssuesClient.edit(a, repo.repoId, number, patch),
      );
    },
    async setParent(to: number | null, from: number | null) {
      if (to !== null)
        await onRepo(s, "repo sub-issue add", (a) =>
          IssuesClient.addSubIssue(a, repo.repoId, to, {
            subIssue: number,
            replaceParent: true,
          }),
        );
      else if (from !== null)
        await onRepo(s, "repo sub-issue remove", (a) =>
          IssuesClient.removeSubIssue(a, repo.repoId, from, number),
        );
    },
    async changeDependency(side, other, on) {
      // One link has one write, on the blocked issue, whichever end's page asks.
      const [blocked, by] =
        side === "blocked_by" ? [number, other] : [other, number];
      await onRepo(s, "repo issue dependency", (a) =>
        IssuesClient.changeBlockedBy(a, repo.repoId, blocked, {
          add: on ? [by] : [],
          remove: on ? [] : [by],
        }),
      );
    },
    async issuesTitled(words, limit) {
      // The # picker's read (lib/projects/pick.ts), the last word as typed so far. It matches a
      // body's words too, so only those whose titles hold every word are kept; a page of
      // TITLED_READ leaves room for that, and for this issue, in the one read.
      const answer = await s.withSeal(async (on) => {
        const { reads } = await s.rest(on);
        s.budget.spend("repo reads reviews");
        return ReadsClient.reviews(reads, {
          filter: "all",
          state: "all",
          kind: "issue",
          repoId: repo.repoId,
          q: words,
          narrow: { prefix: true },
          cursor: null,
          limit: TITLED_READ,
        });
      });
      const want = words
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w !== "");
      return answer.reviews
        .filter((e) => e.number !== number)
        .filter((e) => {
          const t = e.title.toLowerCase();
          return want.every((w) => t.includes(w));
        })
        .slice(0, limit)
        .map((e): TitledIssue => ({
          number: e.number,
          title: e.title,
          state: e.state === "open" ? "open" : "closed",
        }));
    },
    async changeComment(entry, markdown, was) {
      const id = idOf(entry, "comment");
      if (markdown === null) {
        await onRepo(s, "repo comment delete", (a) =>
          IssuesClient.deleteComment(a, repo.repoId, id),
        );
        return;
      }
      const told = await mentionsOf(s, repo.full, [markdown]);
      await onRepo(s, "repo comment edit", (a) =>
        IssuesClient.editComment(a, repo.repoId, id, {
          body: markdown,
          bodyWas: was,
          ...told,
        }),
      );
    },
    async react(target: ReactTarget, content, on) {
      // Taking back what's already gone (pressed twice, or in another tab) is done.
      const gone = (e: unknown) => {
        if (!(e instanceof HttpError && e.status === 404)) throw e;
      };
      if ("reviewComment" in target) {
        const id = idOf(target.reviewComment, "comment");
        await onRepo(s, "repo react", async (a) => {
          if (on) await PullsClient.reactOnLine(a, repo.repoId, id, content);
          else
            await PullsClient.unreactOnLine(a, repo.repoId, id, content).catch(
              gone,
            );
        });
        return;
      }
      const [subject, id] =
        "comment" in target
          ? (["issue-comment", idOf(target.comment, "comment")] as const)
          : (["issue", idOf(target.issue, "issue")] as const);
      await onRepo(s, "repo react", async (a) => {
        if (on) await IssuesClient.react(a, repo.repoId, subject, id, content);
        else
          await IssuesClient.unreact(
            a,
            repo.repoId,
            subject,
            id,
            content,
          ).catch(gone);
      });
    },
    async subscribe(on) {
      await onRepo(s, "repo subscribe", (a) =>
        IssuesClient.subscribeIssue(a, repo.repoId, number, on),
      );
    },
  };
}

/** A new database issue as the New issue form makes it: people by login, labels by name. */
export interface IssueOpening {
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly assignees: readonly string[];
  readonly milestone: number | undefined;
}

/**
 * Open a database issue (POST /issues): the assignees' logins and the body's @mentions as ids in
 * one directory batch, then one call. Its number. Repo drops labels, assignees and a milestone for
 * someone who may not triage, as GitHub does.
 */
export async function openIssue(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  o: IssueOpening,
): Promise<number> {
  // Ticked and typed alike: each person once, then the cap.
  const assignees = [
    ...new Map(o.assignees.map((l) => [l.toLowerCase(), l])).values(),
  ];
  if (assignees.length > MAX_ASSIGNEES)
    throw refused(`At most ${MAX_ASSIGNEES} people can be assigned`);
  const { logins: mentioned, teams } = candidates(o.body, repo.full);
  const asked = [...new Set([...assignees, ...mentioned])];
  const ids =
    asked.length === 0 ? new Map<string, number>() : await accountIds(s, asked);
  const missing = assignees.filter((l) => !ids.has(l.toLowerCase()));
  if (missing.length > 0) throw refused(noOne(missing));
  const create: Issues.Create & IssuesClient.Mentions = {
    title: o.title,
    body: o.body,
    mentions: mentioned.flatMap((l) => ids.get(l.toLowerCase()) ?? []),
    mentionedTeams: teams,
    ...(o.labels.length > 0 ? { labels: o.labels } : {}),
    ...(assignees.length > 0
      ? {
          assignees: assignees.flatMap((l) => ids.get(l.toLowerCase()) ?? []),
        }
      : {}),
    ...(o.milestone === undefined ? {} : { milestone: o.milestone }),
  };
  const i = await onRepo(s, "repo issue open", (a) =>
    IssuesClient.open(a, repo.repoId, create),
  );
  return i.number;
}

/** A new pull request as compare's form opens it: between two of this repository's branches. */
export interface PullOpening {
  readonly title: string;
  readonly body: string;
  /** The branches by short name (`topic/x`, not `refs/heads/topic/x`). */
  readonly head: string;
  readonly base: string;
  readonly draft: boolean;
  /** The repository `head` is in, when it's a fork's: Repo checks the author reads it. */
  readonly headRepoId?: number | undefined;
}

/**
 * Open a pull request (POST /pulls): the body's @mentions as ids in one directory batch (none
 * asked when it names no one), then one call. Repo reads both tips as it opens it, and refuses
 * one already open for the branches, or with nothing between them. Its number.
 */
export async function openPull(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  o: PullOpening,
): Promise<number> {
  const told = await mentionsOf(s, repo.full, [o.body]);
  const create: Pulls.Create & IssuesClient.Mentions = {
    title: o.title,
    body: o.body,
    head: { ref: o.head, repoId: o.headRepoId ?? repo.repoId },
    base: { ref: o.base, repoId: repo.repoId },
    ...told,
    ...(o.draft ? { draft: true } : {}),
  };
  const p = await onRepo(s, "repo pull open", (a) =>
    PullsClient.open(a, repo.repoId, create),
  );
  return p.number;
}
