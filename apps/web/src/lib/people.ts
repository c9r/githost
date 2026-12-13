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
  /** An agent's owner: "builder-7 for ines"; undefined for a person or an ownerless agent. */
  owner: string | undefined;
  role: ExactRole;
  /** Highest role first. */
  sources: PersonSource[];
  /** A direct grant's ref patterns; undefined for every ref. */
  refs: string[] | undefined;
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
  /** `after` for the next page, from the response's Link; undefined on the last. */
  next: string | undefined;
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
const roleOf = (v: unknown): ExactRole => ROLES.find((r) => r === v) ?? "read";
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
/** A non-empty string, else undefined: the API's absent, null and "" are one state here. */
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null;

/** One collaborator as the API sends it; undefined for anything that isn't a person or an agent. */
export function personOf(j: Json): Person | undefined {
  const login = str(j.login);
  if (login === undefined || (j.type !== "User" && j.type !== "Bot"))
    return undefined;
  // agent_owner is {login, type} (API.md).
  const owner = isJson(j.agent_owner) ? str(j.agent_owner.login) : undefined;
  const sources = (Array.isArray(j.sources) ? j.sources : []).flatMap(
    (s: unknown): PersonSource[] => {
      if (!isJson(s)) return [];
      const kind = KINDS.find((k) => k === s.kind);
      if (kind === undefined) return [];
      const team = str(s.team);
      const role =
        str(s.role_name) !== undefined ? roleOf(s.role_name) : undefined;
      return [
        {
          kind,
          ...(team !== undefined ? { team } : {}),
          ...(role !== undefined ? { role } : {}),
        },
      ];
    },
  );
  // Highest first, as the API promises; sorting again costs nothing and keeps the row right if it doesn't.
  sources.sort(
    (a, b) =>
      (b.role !== undefined ? rankOf(b.role) : -1) -
      (a.role !== undefined ? rankOf(a.role) : -1),
  );
  const refs = Array.isArray(j.ref_patterns)
    ? (j.ref_patterns as unknown[]).filter(
        (x): x is string => typeof x === "string",
      )
    : undefined;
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
  after: string | undefined,
): Promise<PeoplePage> {
  let r: Awaited<ReturnType<Api["people"]>>;
  try {
    r = await api.people(repo, after !== undefined ? { after } : {});
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 403) throw e;
    const own: Person = {
      login: owner,
      type: "User",
      owner: undefined,
      role: "admin",
      sources: [{ kind: "owner" }],
      refs: undefined,
    };
    return {
      groups: groupPeople(after !== undefined ? [] : [own]),
      shown: after !== undefined ? 0 : 1,
      next: undefined,
      trimmed: false,
      hidden: true,
    };
  }
  const people = (r.items as Json[])
    .map(personOf)
    .filter((p): p is Person => p !== undefined);
  return {
    groups: groupPeople(people),
    shown: people.length,
    // The API client speaks null for the last page; absence is undefined from here on.
    next: r.next ?? undefined,
    trimmed: r.trimmed,
    hidden: false,
  };
}
