// A repository's public Agents page (githost/githost#257): what each agent last said about the
// repository in the last day, and the pull requests agents got merged. The statuses are the same for
// every reader who may open it: the Repo picks each agent's words (its said/said-now-ops.ts), and
// answers members what it answers strangers once the page is shown to everyone.
//
// On a public repository it's then read as someone who isn't signed in, whoever is looking, so nothing
// meant for one person can reach the page and a cached copy is right for all. On one that only
// signed-in people can read, and while the page isn't shown to everyone, it's read as its viewer: what
// the words point to has only the titles that viewer may see, so two readers' pages can differ.
// Never share a copy of those.
//
// Bounds, in subrequests: 5. Side by side the statuses (1) and the closed pull requests changed last
// (1), then side by side the names (1) and which agents the words mention (1), then what the words
// point to (1).
import {
  agentsByLogins,
  MAX_LOOKUP,
  namedByIds,
} from "@githost/directory/read";
import * as PullsClient from "@githost/repo/pulls-client";
import type { CollabAccess } from "@githost/repo/issues-client";
import * as SaidClient from "@githost/repo/said-client";
import type { Spoke } from "../account/spoke-words";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import { agentsNamed, type RefsNow } from "../status-refs";
import { doneOf, stillHere } from "./at-work-words";
import { onRepo } from "./collab";
import type { FoundRepo } from "./page";

/** Closed pull requests one page reads. */
const READ = 100;

/** A merged pull request, and the agent that brought it. */
export interface Done {
  readonly number: number;
  readonly title: string;
  readonly by: string;
  readonly at: number;
}

export interface AtWork {
  /** What the words point to now. */
  readonly links: RefsNow;
  /** The agents the words mention that githost has, retired ones too, lowercased: each has a page to open. */
  readonly mentioned: ReadonlySet<string>;
  /** Newest first. */
  readonly said: readonly Spoke[];
  readonly done: readonly Done[];
  /** Every one of `done` merged in the last day. */
  readonly today: boolean;
}

/** Whether anyone at all may open the page, signed in or not. */
const forAnyone = ({ view }: FoundRepo): boolean =>
  view.repo.visibility === "public" && view.repo.settings.publicStatuses;

/** `call` as anyone where anyone may open the page, and otherwise as the viewer. */
async function asItsReaders<T>(
  s: Services,
  found: FoundRepo,
  what: string,
  call: (access: CollabAccess) => Promise<T>,
): Promise<T> {
  if (!forAnyone(found)) return onRepo(s, what, call);
  const { RepoDomain } = await s.env();
  s.budget.spend(what);
  return call({ RepoDomain, token: undefined });
}

export async function readAtWork(
  s: Services,
  found: FoundRepo,
  now: number,
): Promise<AtWork> {
  const [said, pulls] = await Promise.all([
    asItsReaders(s, found, "repo statuses", (a) =>
      SaidClient.now(a, found.repoId),
    ),
    asItsReaders(s, found, "repo merged pulls", (a) =>
      PullsClient.list(a, found.repoId, {
        state: "closed",
        sort: "updated",
        direction: "desc",
        limit: READ,
      }),
    ),
  ]);
  const merged = doneOf(
    pulls.items.flatMap((p) =>
      p.merged === null
        ? []
        : [
            {
              number: p.number,
              title: p.issue.title,
              authorId: p.issue.author.accountId,
              at: p.merged.at,
            },
          ],
    ),
    now,
  );
  const ids = [
    ...said.statuses.map((x) => x.agentId),
    ...merged.done.map((x) => x.authorId),
  ];
  if (ids.length > 0) s.budget.spend("directory names by id");
  const mentions = [
    ...new Set(
      said.statuses.flatMap((x) =>
        agentsNamed(x.text).map((login) => login.toLowerCase()),
      ),
    ),
  ].slice(0, MAX_LOOKUP);
  if (mentions.length > 0) s.budget.spend("directory agents by login");
  const directory = await s.directory();
  const [{ agents }, mentioned] = await Promise.all([
    namedByIds(directory, ids),
    agentsByLogins(directory, mentions, "retired-too"),
  ]);
  const repo = found.detail.name;
  const rows = stillHere(said.statuses, agents).map(
    ({ said: x, login }): Spoke => ({
      id: x.agentId,
      login,
      said: {
        text: x.text,
        at: x.at,
        issue: x.issue === null ? null : { repo, ...x.issue },
      },
      withheld: false,
      madeAt: x.at,
      creator: null,
      working: false,
      asleep: false,
      retired: false,
      trouble: null,
      goal: null,
    }),
  );
  return {
    said: rows,
    links: await readStatusLinks(
      s,
      rows.flatMap((r) => (r.said === null ? [] : [r.said])),
      { as: forAnyone(found) ? "anyone" : "viewer" },
    ),
    mentioned: new Set(mentioned.keys()),
    done: merged.done.flatMap(({ authorId, ...p }) => {
      const by = agents.get(authorId)?.login;
      return by === undefined ? [] : [{ ...p, by }];
    }),
    today: merged.today,
  };
}
