// A repository's People (pages/[owner]/[repo]/people.astro): everyone who holds a role on it, from
// every source, as GET /api/v3/repos/:o/:r/collaborators?affiliation=all answers (docs/API.md), in
// a group a role, in GitHub's order: Admin, Maintain, Write, Triage, Read, and within each people before
// agents, each by login, every group paged on its own (the Tenant's GET /reach/people/by-role).
// One row a principal, people and agents mixed; the row says where its highest role comes from.
// The types and grouping lib/repo/people.ts reads the Tenant into.

export type ExactRole = "admin" | "maintain" | "write" | "triage" | "read";
export type SourceKind =
  | "owner"
  | "org"
  | "team"
  | "direct"
  | "maker"
  | "grant";
export interface PersonSource {
  kind: SourceKind;
  /** A team's slug (kind "team"). */
  team?: string;
  /** The role this source gives; absent from servers that send only the highest. */
  role?: ExactRole;
  /** For `maker`: the login of the agent that made it, whose role it acts with. */
  maker?: string | undefined;
}
export interface Person {
  login: string;
  type: "User" | "Bot";
  /** An agent's owner: "builder-7 for ines"; undefined for a person or an ownerless agent. */
  owner: string | undefined;
  /** What it may do here: for an agent, at most what `cappedBy` leaves it (null: nothing). */
  role: ExactRole | null;
  /** For an agent: who above it holds less here, and so caps its role. */
  cappedBy?: string | undefined;
  /** Highest role first. */
  sources: PersonSource[];
  /** A direct grant's ref patterns; undefined for every ref. */
  refs: string[] | undefined;
  /** A direct grant's folders and files; undefined for every path. */
  paths?: string[] | undefined;
  /** An organization's agent's team whose role is above its own, which doesn't reach an organization's own agents. */
  teamAbove?: { team: string; role: ExactRole } | undefined;
}
export type GroupKey = ExactRole | "none";
export interface PeopleGroup {
  key: GroupKey;
  title: string;
  people: Person[];
  /** The cursor for more of this group, as `after` with `role` (its key); undefined: no more. */
  next?: string | undefined;
}
export interface PeoplePage {
  groups: PeopleGroup[];
  /** The rows on this page. */
  shown: number;
  /** `after` for the next page of the one group asked for; undefined on the last, or for every group. */
  next: string | undefined;
  /** The viewer isn't a member of the owning org (nor a writer): its members and teams aren't listed. */
  trimmed: boolean;
  /** The viewer reads only because the repository is public: the API refuses the list (403), and
   *  the page shows the owner alone. */
  hidden: boolean;
}

const GROUPS: readonly {
  key: GroupKey;
  title: string;
  roles: readonly (ExactRole | null)[];
}[] = [
  { key: "admin", title: "Admin", roles: ["admin"] },
  { key: "maintain", title: "Maintain", roles: ["maintain"] },
  { key: "write", title: "Write", roles: ["write"] },
  { key: "triage", title: "Triage", roles: ["triage"] },
  { key: "read", title: "Read", roles: ["read"] },
  // An agent granted here whom someone above caps to nothing: listed, so the cap is said.
  { key: "none", title: "No access", roles: [null] },
];

/** A group's heading, by its key. */
export const GROUP_TITLE: Record<GroupKey, string> = Object.fromEntries(
  GROUPS.map((g) => [g.key, g.title]),
) as Record<GroupKey, string>;

/** People in their groups, each by login; empty groups left out. */
/** A role as the groups' headings spell it. */
export const ROLE_NAME: Record<ExactRole, string> = {
  admin: "Admin",
  maintain: "Maintain",
  write: "Write",
  triage: "Triage",
  read: "Read",
};
const RANK: Record<ExactRole, number> = {
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};

/**
 * An organization's agent's grant, where the role it was added with would give it more: that
 * source and what the grant held it to ("added directly, limited to Read by its grant").
 */
export function grantLimited(
  p: Person,
): { over: PersonSource; to: ExactRole } | undefined {
  const [top, over] = p.sources;
  if (
    top?.kind !== "grant" ||
    top.role === undefined ||
    over?.role === undefined
  )
    return undefined;
  return RANK[over.role] > RANK[top.role] ? { over, to: top.role } : undefined;
}

export function groupPeople(people: readonly Person[]): PeopleGroup[] {
  return GROUPS.map((g) => ({
    key: g.key,
    title: g.title,
    people: people
      .filter((p) => g.roles.includes(p.role))
      .sort((a, b) => a.login.localeCompare(b.login)),
  })).filter((g) => g.people.length > 0);
}
