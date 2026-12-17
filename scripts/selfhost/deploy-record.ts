// The deploy's own record on the instance (journey 10): what it did with the instance at its end,
// held or rolled back and why, sent to `POST /api/admin/instance/deploy` with the deploying
// agent's token. A site administrator's token is needed; any other gets a 403, and the deploy goes
// on, saying it wasn't recorded. Recording never fails a deploy: the instance is already what the
// deploy left it, and the record only says so.

/**
 * What a deploy did. A rollback always says why (the route refuses one without); a hold says nothing.
 * `version` is the deployed commit: the route takes `[0-9A-Za-z][0-9A-Za-z._-]*`, up to 64 characters.
 */
export type DeployRecord =
  | { version: string; outcome: "held" }
  | { version: string; outcome: "rolled_back"; why: string };

/** The body, cut to what the route keeps: `why` at most 300 characters, null on a hold. */
export function recordBody(r: DeployRecord): string {
  if (r.outcome === "held")
    return JSON.stringify({
      version: r.version,
      outcome: r.outcome,
      why: null,
    });
  const said = r.why.replace(/\s+/g, " ").trim().slice(0, 300);
  const why = said !== "" ? said : "Rolled back; the deploy gave no reason.";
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
