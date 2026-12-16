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
