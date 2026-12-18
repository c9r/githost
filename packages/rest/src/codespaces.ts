// GitHub's Codespaces REST API over githost's agents' machines (program#394; docs.github.com/en/rest/codespaces).
// A codespace is an agent's machine: the container githost runs it in, one per agent, which only an agent
// that has run in githost's own container has. Its paths and object are GitHub's, so `gh codespace
// list|view|stop` and `gh api …/start` read them as they read GitHub's.
//
// - `GET /user/codespaces` and `GET /repos/{owner}/{repo}/codespaces`: the caller's agents' machines,
//   those whose latest goal is in that repository for the second. Only what the reader may open is
//   listed (auth's machine rule): a person's own agents, leaving out one on someone else's Claude login.
//   An organization's agents whose chain the reader heads aren't listed yet (one call per organization);
//   each opens by its name.
// - `GET /user/codespaces/{name}`, `POST …/start`, `POST …/stop`, `GET …/machines`: one, by the agent's
//   Account, which decides who may (requireMachineOpener: its person, a person in its chain, never a site
//   administrator; only the login's person where it runs on a Claude login).
// - `GET /repos/{owner}/{repo}/codespaces/machines`: the machine types, for a repository the caller reads.
//
// A codespace's name is `<owner>-<name>-<agent id in base36>`, lowercased: unique (the id) and stable (an
// agent's id never changes), URL-safe, and resolved by its id to the agent's Account with no lookup. A
// name whose words don't match the agent its id names is 404, so a stale or guessed one finds nothing.
//
// Who the codespace's `owner` is: the agent, whose machine it is (a Bot, with its `agent_owner`).
// `billable_owner` is the agent's owner, who pays for it. `repository` is the repository of the agent's
// latest goal. Not known here, and left out rather than made up: `git_status`'s counts (its ref
// too), `location` (Cloudflare places a container itself), the repository's `private`.
//
// States are GitHub's, as the machine's transitions were last told to the agent's Account and its owner's
// list (stateOf): no read asks a container, and a list says the same as one codespace's read.
import {
  codespaceAct,
  getCodespace,
  listCodespaces,
} from "@githost/auth/session-client";
import type * as Session from "@githost/auth/session";
import { isAgentId, reposByIds, reposByNames } from "@githost/directory/read";
import type { DirectoryRepo } from "@githost/directory/read";
import { machineOf, CODESPACE_MACHINES } from "@githost/lib/codespace-machines";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { repoNamedShape } from "@githost/github-shapes/repos";
import { readable as readReadable } from "@githost/repo/reads";
import type { MachineState } from "@githost/lib/machine-state";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "./deps.ts";
import {
  cloneUrl,
  namesOf,
  notFound,
  readableRepo,
  signedIn,
} from "./names.ts";
import { idKeyOf, cursorOf, spanOf, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listOwnCodespaces: 5,
  getOwnCodespace: 4,
  actOnCodespace: 5,
  codespaceMachines: 4,
  repoMachines: 2,
} as const;

/** A codespace's name: `<owner>-<name>-<id in base36>`, lowercased. */
export function codespaceName(agent: {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}): string {
  return (
    agent.owner +
    "-" +
    agent.name +
    "-" +
    agent.id.toString(36)
  ).toLowerCase();
}

/** The agent id a codespace's name ends with; undefined for a name no codespace has. */
export function agentIdOf(name: string): number | undefined {
  const m = /-([0-9a-z]{1,12})$/.exec(name);
  if (m === null || name.length > 256) return undefined;
  const id = parseInt(m[1] ?? "", 36);
  return Number.isSafeInteger(id) && isAgentId(id) ? id : undefined;
}

/**
 * The state GitHub would say: the machine's as last told, except where its agent's session already says
 * more (asked to start or stop, or at work), as one is told a moment before the other. A machine whose
 * state was never told (its agent last started before githost kept it) goes by its session alone.
 */
export function stateOf(
  session: Session.Compact,
  machine: MachineState | null,
): MachineState {
  if (session.state === "stopping") return "ShuttingDown";
  if (machine === "Available") return machine;
  if (session.state === "starting") return "Starting";
  if (session.state === "running" || session.state === "unheard")
    return machine === "ShuttingDown" ? machine : "Available";
  return machine ?? "Shutdown";
}

/** A codespace as the shape takes it, from a list's row or one agent's read. */
interface CodespaceFacts {
  readonly agentId: number;
  readonly displayName: string;
  readonly createdAt: number;
  readonly session: Session.Compact;
  readonly machine: Session.MachineListed;
  readonly activitySince: number | null;
}

/** What names a codespace's people and repository. */
interface CodespaceNames {
  readonly agent: Account;
  readonly owner: Account;
  readonly repo: DirectoryRepo | undefined;
}

/** GitHub's codespace object. */
export function codespaceShape(
  origin: string,
  c: CodespaceFacts,
  n: CodespaceNames,
) {
  const [ownerLogin = "", agentName = ""] = n.agent.login.split("/");
  const name = codespaceName({
    id: c.agentId,
    owner: ownerLogin,
    name: agentName,
  });
  const url = origin + "/api/v3/user/codespaces/" + name;
  const touched = Math.max(
    c.createdAt,
    c.session.since ?? 0,
    c.machine.since ?? 0,
  );
  return {
    id: c.agentId,
    name,
    display_name: c.displayName === "" ? agentName : c.displayName,
    environment_id: String(c.agentId),
    owner: simpleUser(origin, n.agent),
    billable_owner: simpleUser(origin, n.owner),
    repository:
      n.repo === undefined
        ? null
        : repoNamedShape(
            { repoId: n.repo.id, name: n.repo.name },
            {
              origin,
              owner: {
                id: n.repo.ownerId,
                login: n.repo.owner,
                type: n.repo.ownerType,
              },
              cloneUrl: cloneUrl(origin, n.repo.owner, n.repo.name),
            },
          ),
    machine: machineOf(c.machine.size),
    devcontainer_path: null,
    prebuild: false,
    created_at: iso(c.createdAt),
    updated_at: iso(touched),
    last_used_at: iso(Math.max(touched, c.activitySince ?? 0)),
    state: stateOf(c.session, c.machine.state),
    url,
    git_status: {},
    location: null,
    // GitHub's null where there's none to say: never told, or a machine that idleness never shuts (0).
    idle_timeout_minutes:
      c.machine.idleMinutes === 0 ? null : c.machine.idleMinutes,
    web_url:
      origin +
      "/agents/" +
      encodeURIComponent(ownerLogin) +
      "/" +
      encodeURIComponent(agentName) +
      "/machine",
    machines_url: url + "/machines",
    start_url: url + "/start",
    stop_url: url + "/stop",
    pulls_url: null,
    recent_folders: [],
    pending_operation: false,
    // Only the private kind: a port is forwarded to whoever may open the machine, no further.
    runtime_constraints: { allowed_port_privacy_settings: ["private"] },
    pending_operation_disabled_reason: null,
    idle_timeout_notice: null,
    retention_period_minutes: null,
    retention_expires_at: null,
    last_known_stop_notice: null,
  };
}

export type CodespaceShape = ReturnType<typeof codespaceShape>;

/** `owner/name` split, for a directory lookup; undefined for anything else. */
function repoNameOf(
  full: string | null,
): { readonly owner: string; readonly name: string } | undefined {
  if (full === null) return undefined;
  const [owner, name, ...more] = full.split("/");
  return owner === undefined ||
    name === undefined ||
    owner === "" ||
    name === "" ||
    more.length > 0
    ? undefined
    : { owner, name };
}

/**
 * The repositories some codespaces' goals name that the caller reads, by `owner/name` lowercased: the
 * directory's batch and repo's readable read, side by side (2), none for none. A goal someone else set
 * in a repository the caller can't read shows no repository (rev-auth on #394): its id, owner and clone
 * URL are not theirs to learn here.
 */
async function reposNamed(
  deps: Deps,
  fulls: readonly (string | null)[],
): Promise<Map<string, DirectoryRepo>> {
  const names = [
    ...new Map(
      fulls.flatMap((f) => {
        const n = repoNameOf(f);
        return n === undefined || f === null ? [] : [[f.toLowerCase(), n]];
      }),
    ).values(),
  ];
  if (names.length === 0) return new Map();
  const [found, reads] = await Promise.all([
    reposByNames(deps.directory, names),
    readReadable(deps.reads, { names }),
  ]);
  const read = new Set(reads.found.map((f) => f.repo.repoId));
  const out = new Map<string, DirectoryRepo>();
  names.forEach((n, i) => {
    const r = found[i];
    if (r !== undefined && read.has(r.id))
      out.set((n.owner + "/" + n.name).toLowerCase(), r);
  });
  return out;
}

/** A page of codespaces in GitHub's envelope, and the cursor of the next. */
export interface CodespacesPage {
  readonly body: {
    readonly total_count: number;
    readonly codespaces: readonly CodespaceShape[];
  };
  readonly next: string | null;
}

/**
 * `GET /user/codespaces` (`?repository_id=`) and `GET /repos/{owner}/{repo}/codespaces`: a page of the
 * caller's agents' machines they may open, by agent id. An agent, or anyone but a person, has none: only
 * a person opens a machine. Calls: the repository by id when asked (1), the person's list (1), its names
 * and its repositories (3).
 */
export async function listOwnCodespaces(
  deps: Deps,
  q: PageQuery,
  asked:
    | { readonly owner: string; readonly name: string }
    | { readonly id: number }
    | null,
): Promise<CodespacesPage> {
  const viewer = signedIn(deps);
  const empty: CodespacesPage = {
    body: { total_count: 0, codespaces: [] },
    next: null,
  };
  if (isAgentId(viewer.accountId) || (viewer.ownerId ?? null) !== null)
    return empty;
  const { limit, skip } = spanOf(q);
  if (skip > 0)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "page past the first: follow the Link header's next",
    });
  const after = idKeyOf(q);
  let repo: { readonly owner: string; readonly name: string } | null = null;
  if (asked !== null && "id" in asked) {
    const found = (await reposByIds(deps.directory, [asked.id])).get(asked.id);
    if (found === undefined) return empty;
    repo = { owner: found.owner, name: found.name };
  } else repo = asked;
  const page = await listCodespaces(
    deps.auth,
    { accountId: viewer.accountId },
    {
      after,
      limit,
      repo: repo === null ? null : repo.owner + "/" + repo.name,
    },
  );
  if (page.codespaces.length === 0)
    return {
      body: { total_count: page.total, codespaces: [] },
      next: page.next === null ? null : cursorOf("id", page.next),
    };
  const [names, repos] = await Promise.all([
    namesOf(
      deps,
      [],
      [viewer.accountId, ...page.codespaces.map((c) => c.agentId)],
    ),
    reposNamed(
      deps,
      page.codespaces.map((c) => c.machine.repo),
    ),
  ]);
  const owner = names.accounts.get(viewer.accountId);
  const codespaces = page.codespaces.flatMap((c) => {
    const agent = names.accounts.get(c.agentId);
    if (agent === undefined || owner === undefined) return [];
    return [
      codespaceShape(deps.origin, c, {
        agent,
        owner,
        repo: repos.get((c.machine.repo ?? "").toLowerCase()),
      }),
    ];
  });
  return {
    body: { total_count: page.total, codespaces },
    next: page.next === null ? null : cursorOf("id", page.next),
  };
}

/** One codespace shaped from the agent's read, its names looked up (1 batch, and its repository's 1). */
async function shaped(
  deps: Deps,
  name: string,
  agentId: number,
  c: Session.Codespace,
): Promise<CodespaceShape> {
  const [names, repos] = await Promise.all([
    namesOf(deps, [], [agentId, c.ownerId]),
    reposNamed(deps, [c.machine.repo]),
  ]);
  const agent = names.accounts.get(agentId);
  const owner = names.accounts.get(c.ownerId);
  if (agent === undefined || owner === undefined) throw notFound();
  const shape = codespaceShape(
    deps.origin,
    { ...c, activitySince: null },
    { agent, owner, repo: repos.get((c.machine.repo ?? "").toLowerCase()) },
  );
  // The words before its id name this agent, or it's no codespace of this name.
  if (shape.name !== name.toLowerCase()) throw notFound();
  return shape;
}

/** The agent a codespace's name names, or 404. */
function agentNamed(name: string): number {
  const id = agentIdOf(name.toLowerCase());
  if (id === undefined) throw notFound();
  return id;
}

/**
 * `GET /user/codespaces/{name}`: one, by the agent's Account (its machine rule; 404 to anyone else, or
 * where it has no machine). Calls: the Account (1), its names and repository (3).
 */
export async function getOwnCodespace(
  deps: Deps,
  name: string,
  internal = false,
): Promise<CodespaceShape & { readonly connection?: CodespaceConnection }> {
  signedIn(deps);
  const agentId = agentNamed(name);
  const c = await getCodespace(deps.auth, { accountId: agentId }, internal);
  const shape = await shaped(deps, name, agentId, c);
  const tunnel = c.tunnel ?? null;
  return internal && tunnel !== null
    ? { ...shape, connection: connectionOf(deps.origin, shape.name, tunnel) }
    : shape;
}

/**
 * How gh reaches a codespace (`?internal=true`: `gh codespace ssh`, `cp`, `ports`), GitHub's
 * `connection.tunnelProperties`: the Dev Tunnels management API on this instance's own origin, its
 * tunnel named as the codespace is, and the two tokens its Account minted for the reader. gh's SDK puts
 * the cluster in front of the host unless the host already starts with it, so the cluster is the host's
 * first label and the calls stay on this origin (runner-tunnel tried it with gh 2.108).
 */
export interface CodespaceConnection {
  readonly tunnelProperties: {
    readonly connectAccessToken: string;
    readonly managePortsAccessToken: string;
    readonly serviceUri: string;
    readonly tunnelId: string;
    readonly clusterId: string;
    readonly domain: string;
  };
}

/** The cluster and domain gh's SDK takes for this origin: its host's first label, and its host. */
export function tunnelClusterOf(origin: string): {
  readonly clusterId: string;
  readonly domain: string;
} {
  const url = new URL(origin);
  return { clusterId: url.hostname.split(".")[0] ?? "", domain: url.host };
}

function connectionOf(
  origin: string,
  name: string,
  tunnel: Session.CodespaceTunnel,
): CodespaceConnection {
  return {
    tunnelProperties: {
      connectAccessToken: tunnel.connect,
      managePortsAccessToken: tunnel.ports,
      serviceUri: new URL("/", origin).href,
      tunnelId: name,
      ...tunnelClusterOf(origin),
    },
  };
}

/**
 * `POST /user/codespaces/{name}/start` or `/stop`: GitHub's start (the machine woken, the agent left
 * asleep) or stop (an asleep agent's machine sent down; 409 while its agent works in it), then the
 * codespace. The name's words are checked before acting, against the directory (1). Calls: that, the
 * Account (1), its repository (2).
 */
export async function actOnCodespace(
  deps: Deps,
  name: string,
  act: "start" | "stop",
): Promise<CodespaceShape> {
  signedIn(deps);
  const agentId = agentNamed(name);
  // Nothing is woken or stopped by a name that isn't this agent's.
  const named = await namesOf(deps, [], [agentId]);
  const agent = named.accounts.get(agentId);
  const [owner = "", agentName = ""] = (agent?.login ?? "").split("/");
  if (
    agent === undefined ||
    named.retired.has(agentId) ||
    codespaceName({ id: agentId, owner, name: agentName }) !==
      name.toLowerCase()
  )
    throw notFound();
  const c = await codespaceAct(deps.auth, { accountId: agentId }, act);
  return await shaped(deps, name, agentId, c);
}

/** GitHub's machines list: every machine type. */
const machinesBody = () => ({
  total_count: CODESPACE_MACHINES.length,
  machines: CODESPACE_MACHINES,
});

/**
 * `GET /user/codespaces/{name}/machines`: the machine types it may move to, for one who may open it:
 * every size, as a start may name any (getOwnCodespace's 4).
 */
export async function codespaceMachines(deps: Deps, name: string) {
  await getOwnCodespace(deps, name);
  return machinesBody();
}

/** `GET /repos/{owner}/{repo}/codespaces/machines`: the machine types, for a repository the caller reads (2). */
export async function repoMachines(deps: Deps, owner: string, repo: string) {
  signedIn(deps);
  await readableRepo(deps, owner, repo);
  return machinesBody();
}
