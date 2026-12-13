// A repository's People (pages/[owner]/[repo]/people.astro): everyone who holds a role on it, from
// every source, as GET /api/v3/repos/:o/:r/collaborators?affiliation=all answers (docs/API.md), in
// three groups by the access the role gives: Admin, Write (maintain, write), Read (triage, read).
// One row a principal, people and agents mixed; the row says where its highest role comes from.
import { ApiError, type Api } from "./api";

export type ExactRole = "admin" | "maintain" | "write" | "triage" | "read";
export type SourceKind = "owner" | "org" | "team" | "direct";
export interface PersonSource {
  kind: SourceKind;
  /** A team's slug (kind "team"). */
  team?: string;
  /** The role this source gives; absent from servers that send only the highest. */
  role?: ExactRole;
}
export interface Person {
  login: string;
  type: "User" | "Bot";
  /** An agent's owner: "builder-7 for ines". */
  owner: string | null;
  role: ExactRole;
  /** Highest role first. */
  sources: PersonSource[];
  /** A direct grant's ref patterns; null for every ref. */
  refs: string[] | null;
}
export type GroupKey = "admin" | "write" | "read";
export interface PeopleGroup {
  key: GroupKey;
  title: string;
  people: Person[];
}
export interface PeoplePage {
  groups: PeopleGroup[];
  /** The rows on this page. */
  shown: number;
  /** `after` for the next page, from the response's Link; null on the last. */
  next: string | null;
  /** The viewer isn't a member of the owning org (nor a writer): its members and teams aren't listed. */
  trimmed: boolean;
  /** The viewer reads only because the repository is public: the API refuses the list (403), and
   *  the page shows the owner alone. */
  hidden: boolean;
}

const ROLES: readonly ExactRole[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];
const roleOf = (v: unknown): ExactRole =>
  ROLES.includes(v as ExactRole) ? (v as ExactRole) : "read";
const rankOf = (r: ExactRole) => ROLES.indexOf(r);
const KINDS: readonly SourceKind[] = ["owner", "org", "team", "direct"];
const GROUPS: readonly {
  key: GroupKey;
  title: string;
  roles: readonly ExactRole[];
}[] = [
  { key: "admin", title: "Admin", roles: ["admin"] },
  { key: "write", title: "Write", roles: ["maintain", "write"] },
  { key: "read", title: "Read", roles: ["triage", "read"] },
];

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** One collaborator as the API sends it; null for anything that isn't a person or an agent. */
export function personOf(j: Json): Person | null {
  const login = str(j.login);
  if (!login || (j.type !== "User" && j.type !== "Bot")) return null;
  // agent_owner is {login, type} (API.md).
  const owner =
    j.agent_owner && typeof j.agent_owner === "object"
      ? str((j.agent_owner as Json).login)
      : null;
  const sources = (
    Array.isArray(j.sources) ? (j.sources as Json[]) : []
  ).flatMap((s): PersonSource[] => {
    const kind =
      s && KINDS.includes(s.kind as SourceKind) ? (s.kind as SourceKind) : null;
    if (!kind) return [];
    const role = str(s.role_name) ? roleOf(s.role_name) : undefined;
    return [
      {
        kind,
        ...(str(s.team) ? { team: str(s.team)! } : {}),
        ...(role ? { role } : {}),
      },
    ];
  });
  // Highest first, as the API promises; sorting again costs nothing and keeps the row right if it doesn't.
  sources.sort(
    (a, b) => (b.role ? rankOf(b.role) : -1) - (a.role ? rankOf(a.role) : -1),
  );
  const refs = Array.isArray(j.ref_patterns)
    ? (j.ref_patterns as unknown[]).filter(
        (x): x is string => typeof x === "string",
      )
    : null;
  return {
    login,
    type: j.type,
    owner,
    role: roleOf(j.role_name),
    sources,
    refs,
  };
}

/** People in their groups, each by login; empty groups left out. */
export function groupPeople(people: readonly Person[]): PeopleGroup[] {
  return GROUPS.map((g) => ({
    key: g.key,
    title: g.title,
    people: people
      .filter((p) => g.roles.includes(p.role))
      .sort((a, b) => a.login.localeCompare(b.login)),
  })).filter((g) => g.people.length > 0);
}

/** A page of the repository's people (one API call). Someone reading only because the repository
 *  is public is refused the list (403, as GitHub does without push access): they see its owner. */
export async function loadPeople(
  api: Api,
  repo: string,
  owner: string,
  after: string | null,
): Promise<PeoplePage> {
  let r: Awaited<ReturnType<Api["people"]>>;
  try {
    r = await api.people(repo, after ? { after } : {});
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 403) throw e;
    const own: Person = {
      login: owner,
      type: "User",
      owner: null,
      role: "admin",
      sources: [{ kind: "owner" }],
      refs: null,
    };
    return {
      groups: groupPeople(after ? [] : [own]),
      shown: after ? 0 : 1,
      next: null,
      trimmed: false,
      hidden: true,
    };
  }
  const people = (r.items as Json[])
    .map(personOf)
    .filter((p): p is Person => p !== null);
  return {
    groups: groupPeople(people),
    shown: people.length,
    next: r.next,
    trimmed: r.trimmed,
    hidden: false,
  };
}
