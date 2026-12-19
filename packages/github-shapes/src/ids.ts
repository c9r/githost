// Node ids (docs/api/graphql.md, "GraphQL"): `<prefix>_<base64url(payload)>`, with GitHub's type
// prefixes. The payload names the repository by id and name, `<repoId>:<owner>/<name>`, then the
// object's key within it (`:<number>` or `:<id>`). The id addresses the repository; the name keeps
// ids readable and makes an old node id NOT_FOUND once its name is reused by another repository.
// Accounts keep the REST node_id, which needs no repository.

const PREFIX = {
  Repository: "R",
  Issue: "I",
  PullRequest: "PR",
  IssueComment: "IC",
  PullRequestReview: "PRR",
  PullRequestReviewComment: "PRRC",
  Label: "LA",
  Milestone: "MI",
  Commit: "C",
  CheckRun: "CR",
  CheckSuite: "CS",
  StatusContext: "SC",
  WorkflowRun: "WFR",
  Artifact: "AR",
  Workflow: "W",
  Ref: "REF",
  MergeQueue: "MQ",
  MergeQueueEntry: "MQE",
  RepositoryInvitation: "RI",
} as const;

export type NodeType = keyof typeof PREFIX;
// A Map, so a prefix from a client's id finds only our own types, never Object's prototype.
const TYPE_OF = new Map(
  Object.entries(PREFIX).map(([t, p]) => [p as string, t as NodeType]),
);

export interface NodeRef {
  type: NodeType;
  repoId: number;
  owner: string;
  name: string;
  /** The object within the repository ("" for the repository itself). */
  key: string;
}

const b64u = (s: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
function unb64u(s: string): string | undefined {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(bin, (ch) => ch.charCodeAt(0)),
    );
  } catch {
    return undefined;
  }
}

/**
 * One number for an object its scope numbers itself, as GitHub's ids are one number: the scope's id
 * (below 2^31) times 2^22, plus the object's number there (below 2^22, about four million), inside
 * 2^53, so JavaScript holds it exactly. Nothing is stored or looked up: pairOf reads both back.
 */
const PAIR_SHIFT = 2 ** 22;
const PAIR_LIMIT = 2 ** 31;

/** `number` of `scope` as one id. Throws for a pair no id can hold, rather than answer a rounded one. */
export function pairId(scope: number, number: number): number {
  if (
    !Number.isSafeInteger(scope) ||
    scope < 1 ||
    scope >= PAIR_LIMIT ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    number >= PAIR_SHIFT
  )
    throw new RangeError(
      "no id holds number " + String(number) + " of " + String(scope),
    );
  return scope * PAIR_SHIFT + number;
}

/** The scope and number an id names; undefined for a number pairId never makes. */
export function pairOf(
  id: number,
): { readonly scope: number; readonly number: number } | undefined {
  if (!Number.isSafeInteger(id) || id < 1) return undefined;
  const scope = Math.floor(id / PAIR_SHIFT);
  const number = id % PAIR_SHIFT;
  return scope < 1 || scope >= PAIR_LIMIT || number < 1
    ? undefined
    : { scope, number };
}

/**
 * An issue's or pull request's `id` (REST, webhooks, a workflow's event): its repository and its
 * number, so it names one issue on the whole of githost. Its number alone is never an id.
 */
export function issueId(repoId: number, number: number): number {
  return pairId(repoId, number);
}

/** The repository and number an issue's `id` names; undefined for anything else, a bare number included. */
export function issueOf(
  id: number,
): { readonly repoId: number; readonly number: number } | undefined {
  const pair = pairOf(id);
  return pair === undefined
    ? undefined
    : { repoId: pair.scope, number: pair.number };
}

export function nodeId(
  type: NodeType,
  repo: { id: number; owner: string; name: string },
  key: string | number = "",
): string {
  return `${PREFIX[type]}_${b64u(`${repo.id}:${repo.owner}/${repo.name}${key === "" ? "" : `:${key}`}`)}`;
}

/** The node an id names, or undefined for anything that isn't one of ours. */
/**
 * An issue type's node id (`IT_`): an organization's, so it names the owner by login and the type
 * by its id there, and needs no repository. A renamed owner's old ids name nothing, as a repository's do.
 */
export function issueTypeNodeId(owner: string, typeId: number): string {
  return `IT_${b64u(`${owner}:${typeId}`)}`;
}

/**
 * A program's node id as performed_via_github_app's app (`A_`): by its app id alone (lib's
 * viaAppOf), since it's no repository's.
 */
export function appNodeId(appId: number): string {
  return `A_${b64u(String(appId))}`;
}

/**
 * A program's slug, as GitHub's app has one (githost#112): its token's name, lowercased to letters,
 * digits and dashes, then its person's account id and its app id in base 36. Token names aren't
 * unique, even for one person, so the two ids are what find it (parseAppSlug); the name only reads.
 */
export function appSlug(name: string, ownerId: number, appId: number): string {
  const readable = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return [readable, ownerId.toString(36), appId.toString(36)]
    .filter((part) => part !== "")
    .join("-");
}

/** The ids appSlug put in a slug, or undefined when it isn't one appSlug makes. */
export function parseAppSlug(
  slug: string,
): { readonly ownerId: number; readonly appId: number } | undefined {
  const m =
    /^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?([0-9a-z]{1,11})-([0-9a-z]{1,11})$/.exec(
      slug,
    );
  if (m === null) return undefined;
  const [, owner, app] = m;
  if (owner === undefined || app === undefined) return undefined;
  const ownerId = Number.parseInt(owner, 36);
  const appId = Number.parseInt(app, 36);
  return Number.isSafeInteger(ownerId) &&
    Number.isSafeInteger(appId) &&
    ownerId > 0 &&
    appId > 0 &&
    ownerId.toString(36) === owner &&
    appId.toString(36) === app
    ? { ownerId, appId }
    : undefined;
}

/** The kinds of a Project's node ids (GitHub's prefixes), each naming the Project by its id. */
const PROJECT_PREFIX = {
  ProjectV2: "PVT",
  ProjectV2Item: "PVTI",
  ProjectV2Field: "PVTF",
  ProjectV2SingleSelectField: "PVTSSF",
  ProjectV2IterationField: "PVTIF",
  ProjectV2View: "PVTV",
  ProjectV2Workflow: "PWF",
  DraftIssue: "DI",
} as const;

export type ProjectNodeType = keyof typeof PROJECT_PREFIX;

/**
 * A Project's node id, or one of its parts': `<prefix>_<base64url("<projectId>[:<key>]")>`. The
 * Project's id addresses its object, so a mutation needs no directory read.
 */
export function projectNodeId(
  type: ProjectNodeType,
  projectId: number,
  key?: number,
): string {
  return `${PROJECT_PREFIX[type]}_${b64u(String(projectId) + (key === undefined ? "" : ":" + String(key)))}`;
}

/** What a Project's node id names, or undefined for anything else. */
export function parseProjectNodeId(id: string):
  | {
      readonly type: ProjectNodeType;
      readonly projectId: number;
      readonly key: number | undefined;
    }
  | undefined {
  const [, prefix, payload] = /^([A-Z]+)_([A-Za-z0-9_-]+)$/.exec(id) ?? [];
  const type = (Object.keys(PROJECT_PREFIX) as ProjectNodeType[]).find(
    (t) => PROJECT_PREFIX[t] === prefix,
  );
  const s = payload === undefined ? undefined : unb64u(payload);
  const [, project, key] =
    (s === undefined ? undefined : /^(\d+)(?::(\d+))?$/.exec(s)) ?? [];
  if (type === undefined || project === undefined) return undefined;
  const projectId = Number(project);
  if (!Number.isSafeInteger(projectId) || projectId < 1) return undefined;
  if (type !== "ProjectV2" && key === undefined) return undefined;
  return { type, projectId, key: key === undefined ? undefined : Number(key) };
}

/** The owner and type an issue type's node id names, or undefined for anything else. */
export function parseIssueTypeNodeId(
  id: string,
): { readonly owner: string; readonly typeId: number } | undefined {
  const [, payload] = /^IT_([A-Za-z0-9_-]+)$/.exec(id) ?? [];
  const s = payload === undefined ? undefined : unb64u(payload);
  const [, owner, typeId] =
    (s === undefined ? undefined : /^([^/:]+):(\d+)$/.exec(s)) ?? [];
  if (owner === undefined || typeId === undefined) return undefined;
  return { owner, typeId: Number(typeId) };
}

export function parseNodeId(id: string): NodeRef | undefined {
  const [, prefix, payload] = /^([A-Z]+)_([A-Za-z0-9_-]+)$/.exec(id) ?? [];
  const type = prefix === undefined ? undefined : TYPE_OF.get(prefix);
  if (type === undefined || payload === undefined) return undefined;
  const s = unb64u(payload);
  const [, repoId, owner, name, key] =
    (s === undefined
      ? undefined
      : /^(\d+):([^/:]+)\/([^/:]+)(?::(.+))?$/.exec(s)) ?? [];
  if (repoId === undefined || owner === undefined || name === undefined)
    return undefined;
  return { type, repoId: Number(repoId), owner, name, key: key ?? "" };
}
