// The deploy's own record on the instance (journey 10), as GitHub's Deployments
// (docs/api/deployments.md): at its start a deployment of the commit to the environment named for the
// instance's host, in the repository the instance's deploys are recorded in (api's DEPLOYMENTS_REPO),
// with an `in_progress` status; at its end a status saying how it went: `success` when it held,
// `failure` when it rolled back, `error` when it stopped partway with nothing rolled back. Home's
// line for a site administrator reads the newest one (GET /api/admin/instance).
//
// The deploying agent's token needs `deployments: write` on that repository. Recording never fails a
// deploy: the instance is already what the deploy left it, and the record only says so. Anything
// refused is one line in the deploy's output, and the deploy goes on.

/** Where a deploy is recorded. */
export interface DeploymentTarget {
  /** The instance's host: where the API is, and the environment's name. */
  readonly host: string;
  readonly token: string;
  /** `owner/name`, as DEPLOYMENTS_REPO says it. */
  readonly repo: string;
  readonly post?:
    | ((url: string, init: RequestInit) => Promise<Response>)
    | undefined;
}

/** How a deploy ended. */
export type DeployEnd =
  | { readonly state: "success" }
  /** Rolled back: what went up went back. */
  | { readonly state: "failure"; readonly why: string }
  /** Stopped partway, with nothing rolled back: the Workers stand on two versions. */
  | { readonly state: "error"; readonly why: string };

/** What's deployed: the commit, and how it was asked for. */
export interface Deploying {
  /** The whole commit id: GitHub's Deployments take and filter by whole shas. */
  readonly commit: string;
  /** The checkout had changes no commit holds: what went up isn't quite the commit. */
  readonly dirty?: boolean | undefined;
  /** --ref as it was named: a branch, or a commit. */
  readonly ref?: string | undefined;
  /** --only's Worker. */
  readonly only?: string | undefined;
}

/** What starting the record did: the deployment's id when it was made, and the line to say. */
export interface Started {
  readonly id: number | undefined;
  readonly line: string;
}

/** GitHub's most for a status's description. */
const DESCRIPTION_MAX = 140;

/** A status's description: one line, at most 140 characters, cut with an ellipsis. */
export function statusDescription(end: DeployEnd): string {
  if (end.state === "success") return "Held through the changeover.";
  const said = end.why.replace(/\s+/g, " ").trim();
  const why =
    said !== ""
      ? said
      : end.state === "failure"
        ? "Rolled back; the deploy gave no reason."
        : "Stopped partway; the deploy gave no reason.";
  return why.length <= DESCRIPTION_MAX
    ? why
    : why.slice(0, DESCRIPTION_MAX - 1).trimEnd() + "…";
}

/** One line for a refusal or a failure: why it wasn't recorded. */
export function refusedLine(status: number | undefined, body: string): string {
  if (status === undefined) return `not recorded: no answer (${body})`;
  if (status === 401 || status === 403)
    return "not recorded: the deploying token can't write deployments there (it needs deployments: write)";
  if (status === 404)
    return "not recorded: the instance has no such repository, or no Deployments API yet";
  if (status === 422)
    return `not recorded: the repository doesn't have this commit (${body.slice(0, 200)})`;
  return `not recorded: HTTP ${status}: ${body.slice(0, 200)}`;
}

/** One call to the instance's REST API, never throwing: its status and body, or why there was none. */
async function call(
  t: DeploymentTarget,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number | undefined; text: string }> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  try {
    const res = await (t.post ?? fetch)(
      `https://${t.host}/api/v3/repos/${t.repo}${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${t.token}`,
          accept: "application/vnd.github+json",
          "user-agent": "githost-selfhost-deploy",
          ...(text === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": String(
                  new TextEncoder().encode(text).byteLength,
                ),
              }),
        },
        ...(text === undefined ? {} : { body: text }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    return { status: res.status, text: await res.text() };
  } catch (error) {
    return { status: undefined, text: String(error) };
  }
}

const idOf = (text: string): number | undefined => {
  try {
    const v: unknown = JSON.parse(text);
    const id =
      typeof v === "object" && v !== null && "id" in v ? v.id : undefined;
    return typeof id === "number" && Number.isSafeInteger(id) ? id : undefined;
  } catch {
    return undefined;
  }
};

const environmentUrl = (t: DeploymentTarget): string => `https://${t.host}`;

/** A commit id, whole or abbreviated, rather than a branch's name. */
const looksLikeSha = (ref: string): boolean => /^[0-9a-f]{7,40}$/i.test(ref);

/**
 * The deployment's ref: --ref's branch when that branch, in the repository, is at the commit being
 * deployed, so an admin sees which branch went up; otherwise the commit itself (a deploy of this
 * checkout, of a commit, or of a branch that moved on or lives elsewhere), and --ref's name stays in
 * the payload. One read, only for a branch.
 */
async function refFor(t: DeploymentTarget, d: Deploying): Promise<string> {
  const branch = d.ref;
  if (branch === undefined || branch === "" || looksLikeSha(branch))
    return d.commit;
  const got = await call(t, "GET", `/branches/${encodeURIComponent(branch)}`);
  if (got.status !== 200) return d.commit;
  try {
    const v: unknown = JSON.parse(got.text);
    const commit =
      typeof v === "object" && v !== null && "commit" in v
        ? v.commit
        : undefined;
    const sha =
      typeof commit === "object" && commit !== null && "sha" in commit
        ? commit.sha
        : undefined;
    return sha === d.commit ? branch : d.commit;
  } catch {
    return d.commit;
  }
}

/**
 * At a deploy's start: a deployment of the commit to the host's environment, and its `in_progress`.
 * Its ref is --ref's branch where that's where the commit is (refFor), else the commit, which needn't
 * be on any branch's tip: the repository must have it. The payload says how it was asked for.
 */
export async function startDeployment(
  t: DeploymentTarget,
  d: Deploying,
): Promise<Started> {
  if (t.repo === "")
    return {
      id: undefined,
      line: "not recorded: no DEPLOYMENTS_REPO names where this instance's deploys go (githost.config.jsonc's vars)",
    };
  const ref = await refFor(t, d);
  const made = await call(t, "POST", "/deployments", {
    ref,
    environment: t.host,
    auto_merge: false,
    required_contexts: [],
    production_environment: true,
    description: "pnpm selfhost",
    payload: {
      tool: "pnpm selfhost",
      ...(d.ref !== undefined && d.ref !== "" ? { ref: d.ref } : {}),
      ...(d.only !== undefined ? { only: d.only } : {}),
      ...(d.dirty === true ? { dirty: true } : {}),
    },
  });
  const id = made.status === 201 ? idOf(made.text) : undefined;
  if (id === undefined)
    return { id: undefined, line: refusedLine(made.status, made.text) };
  const going = await call(t, "POST", `/deployments/${id}/statuses`, {
    state: "in_progress",
    environment_url: environmentUrl(t),
    auto_inactive: false,
  });
  const what = ref === d.commit ? "" : ` (${ref})`;
  return {
    id,
    line:
      going.status === 201
        ? `recording as deployment ${id}${what} of ${t.repo} to ${t.host}`
        : `deployment ${id} made, but its in_progress wasn't: ${refusedLine(going.status, going.text)}`,
  };
}

/** At a deploy's end: the status that says how it went. Undefined `id`: nothing was started. */
export async function endDeployment(
  t: DeploymentTarget,
  id: number | undefined,
  end: DeployEnd,
): Promise<string> {
  if (id === undefined) return "not recorded (it wasn't started)";
  const said = await call(t, "POST", `/deployments/${id}/statuses`, {
    state: end.state,
    description: statusDescription(end),
    environment_url: environmentUrl(t),
  });
  return said.status === 201
    ? `recorded: deployment ${id}, ${end.state} (https://${t.host}/${t.repo}/deployments)`
    : refusedLine(said.status, said.text);
}

/** --resume: the newest deployment of `commit` to the host's environment, the one it finishes. */
export async function findDeployment(
  t: DeploymentTarget,
  commit: string,
): Promise<number | undefined> {
  if (t.repo === "") return undefined;
  const q = new URLSearchParams({
    sha: commit,
    environment: t.host,
    per_page: "1",
  });
  const found = await call(t, "GET", `/deployments?${q.toString()}`);
  if (found.status !== 200) return undefined;
  try {
    const v: unknown = JSON.parse(found.text);
    return Array.isArray(v) && v.length > 0
      ? idOf(JSON.stringify(v[0]))
      : undefined;
  } catch {
    return undefined;
  }
}
