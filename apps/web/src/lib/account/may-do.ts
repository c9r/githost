// What an agent may do, for its page's section of that name: the grant auth holds for it, said in
// sentences, each limit that's in force and nothing about what isn't limited. It only reads. The
// grant is a ceiling: in each repository the agent also needs a role, which one sentence says.
//
// Auth decides who reads a grant (the agent, its person, its chain, its organization's owners), so a
// refusal leaves the section out. A read that failed says so: a page that can't tell must never look
// like an agent with no limits.
//
// Bounds, in subrequests: readMayDo 1. The repositories it names join the page's own batch of names.
import type * as Agents from "@githost/auth/agents";
import * as AgentsClient from "@githost/auth/agents-client";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { TOKEN_PERMISSIONS } from "../tokens";

/** The grant as read: auth's answer; "unread" where the read failed; null where auth refuses the viewer. */
export type MayDoRead = Agents.GrantAnswer | "unread" | null;

/** One thing it may or may not do. */
export interface MaySentence {
  readonly words: string;
  /** Repositories the words introduce, as `owner/name`: the viewer reads each. */
  readonly repos: readonly string[];
  /** How many more the words introduce, unnamed: past MAY_REPOS, hidden from the viewer, or gone. */
  readonly more: number;
  /** Refs or folders the words introduce, as they're written. */
  readonly code: readonly string[];
  /** The day the words end on; null for none. */
  readonly on: number | null;
  /** The words end on "its repositories", whose tab shows its role in each. */
  readonly roles: boolean;
}

/** What the page shows: the sentences, or that they couldn't be read; null for no section. */
export type MayDo = readonly MaySentence[] | "unread" | null;

/** The most of a grant's repositories the page names; it counts the rest. */
export const MAY_REPOS = 10;

/** Agent `accountId`'s grant, on the viewer's seal. */
export async function readMayDo(
  s: Services,
  accountId: number,
): Promise<MayDoRead> {
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("auth agent grant");
      return AgentsClient.getGrant(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId },
      );
    });
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    console.error("an agent's grant couldn't be read", e);
    return "unread";
  }
}

/** The repositories the page is to name, by id: the first MAY_REPOS a grant chooses. */
export const mayDoRepos = (read: MayDoRead): readonly number[] =>
  read === null ||
  read === "unread" ||
  read.covers === null ||
  read.covers.repos === "all"
    ? []
    : read.covers.repos.slice(0, MAY_REPOS);

const LABELS = new Map<string, string>(
  TOKEN_PERMISSIONS.map((p) => [p.key, p.label.toLowerCase()]),
);

const listed = (xs: readonly string[]): string =>
  xs.length < 2
    ? xs.join("")
    : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1] ?? ""}`;

const said = (
  words: string,
  rest: Partial<Omit<MaySentence, "words">> = {},
): MaySentence => ({ words, repos: [], more: 0, code: [], on: null, roles: false, ...rest });

/**
 * The sentences for `read` at `now`. `nameOf` names a repository the viewer reads, and nothing else.
 *
 * `covers` is what the agent may do at most, where `grant` is only what was set: with none set, a
 * person's agent has no ceiling but its roles (covers null), and an organization's may only read.
 */
export function mayDo(
  read: MayDoRead,
  nameOf: (repoId: number) => string | undefined,
  now: number,
): MayDo {
  if (read === null || read === "unread") return read;
  const g = read.covers;
  if (g === null) return [said("Does whatever its role allows in each of", { roles: true })];
  // Past its end, every request it signs is refused, reads of public repositories included (auth's
  // sealGrantVersion, repo's can), so nothing else the grant says is true any more. It isn't "can't do
  // anything": what's public reads signed out, and its session isn't ended by this.
  if (g.expiresAt !== null && g.expiresAt <= now)
    return [
      said("githost refuses every request it makes as itself: its access ended on", {
        on: g.expiresAt,
      }),
    ];
  const having = (access: "read" | "write") =>
    Object.entries(g.scopes)
      .filter(([, a]) => a === access)
      .map(([k]) => LABELS.get(k) ?? k.replaceAll("_", " "));
  const writes = having("write");
  const reads = having("read");
  if (writes.length === 0 && reads.length === 0)
    return [said("Has no permissions until its access is set")];
  const out: MaySentence[] = [];
  if (writes.length > 0) out.push(said(`Can read and change ${listed(writes)}`));
  if (reads.length > 0) out.push(said(`Can read ${listed(reads)}, and not change them`));
  if (g.repos !== "all") {
    const repos = g.repos
      .slice(0, MAY_REPOS)
      .flatMap((id) => nameOf(id) ?? []);
    const more = g.repos.length - repos.length;
    out.push(
      g.repos.length === 0
        ? said("Works in no repository yet")
        : repos.length === 0
          ? said(
              more === 1
                ? "Works only in 1 repository, which isn't shown to you"
                : `Works only in ${String(more)} repositories, which aren't shown to you`,
            )
          : said("Works only in", { repos, more }),
    );
  }
  if (g.makesRepos)
    out.push(said("Can make repositories, and works in those it makes"));
  if (g.refs !== null)
    out.push(
      g.refs.length === 0
        ? said("Can't push")
        : said("Pushes only to", { code: g.refs }),
    );
  if (g.paths !== null)
    out.push(
      g.paths.length === 0
        ? said("Can't change any file")
        : said("Changes only", { code: g.paths }),
    );
  out.push(said("Is also held to its role in each of", { roles: true }));
  if (g.expiresAt !== null)
    out.push(
      said("Its access ends, and githost refuses its requests, on", {
        on: g.expiresAt,
      }),
    );
  return out;
}
