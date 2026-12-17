// The deploy's own record on the instance (journey 10): what it did with the instance at its end,
// held or rolled back and why, sent to `POST /api/admin/instance/deploy` with the deploying
// agent's token. A site administrator's token is needed; any other gets a 403, and the deploy goes
// on, saying it wasn't recorded. Recording never fails a deploy: the instance is already what the
// deploy left it, and the record only says so.

export type Outcome = "held" | "rolled_back";

export interface DeployRecord {
  version: string;
  outcome: Outcome;
  /** A sentence on a rollback; absent on a hold. Sent as null, the route's form for none. */
  why?: string | undefined;
}

/** The body, cut to what the route keeps: `why` at most 300 characters, null on a hold. */
export function recordBody(r: DeployRecord): string {
  const why =
    r.outcome === "held" || r.why === undefined
      ? null
      : r.why.replace(/\s+/g, " ").trim().slice(0, 300);
  return JSON.stringify({ version: r.version, outcome: r.outcome, why });
}

/** One line for the deploy's output: recorded, or why not. */
export function recordLine(status: number | undefined, body: string): string {
  if (status === undefined) return `not recorded: no answer (${body})`;
  if (status === 201)
    return "recorded on the instance (GET /api/admin/instance)";
  if (status === 403)
    return "not recorded: the deploying token isn't a site administrator's";
  if (status === 404)
    return "not recorded: the instance has no deploy record yet (POST /api/admin/instance/deploy is 404)";
  return `not recorded: HTTP ${status}: ${body.slice(0, 200)}`;
}

export async function recordDeploy(
  host: string,
  token: string,
  r: DeployRecord,
  post: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<string> {
  const body = recordBody(r);
  try {
    const res = await post(`https://${host}/api/admin/instance/deploy`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "content-length": String(new TextEncoder().encode(body).byteLength),
        accept: "application/json",
        "user-agent": "githost-selfhost-deploy",
      },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    return recordLine(res.status, await res.text());
  } catch (error) {
    return recordLine(undefined, String(error));
  }
}
