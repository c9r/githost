// The acceptance interface (the charter's, "Acceptance"): three endpoints whose paths, bodies and
// status codes are fixed, as the gateway answers them and tests/api/acceptance.ts pins them.
// - `POST /acceptance/agents {name}` → 201 `{name, token}`;
// - `POST /acceptance/repos {name, writers, readers, admins?}` → 201 `{url}`; admins is this
//   system's addition (the gateway ignores it), for what only an admin may do, such as branch
//   protection, done through the REST API as that agent;
// - `GET /acceptance/repos/<name>/log` → 200 `[{agent, ref, old, new}]`, every ref update, oldest
//   first, with the agent that made it.
// Each takes `Authorization: Bearer <ACCEPTANCE_TOKEN>`, compared in constant time; anything else is
// 401 `{"error": "unauthorized"}`. An instance without ACCEPTANCE_TOKEN doesn't serve the interface:
// 404 `{"error": "not found"}`, no door to knock on. Errors are `{"error": <message>}`.

/** The built-in org that owns the acceptance agents and repositories: its directory id and login. */
const ACCEPTANCE_ORG_ID = 1;
const ACCEPTANCE_OWNER = "acceptance";

import { ACCEPTANCE_AGENTS } from "@githost/auth/names";

/** The most admins, writers and readers one repository is made with: one Tenant call's grants. */
const MAX_GRANTS = 100;

/** `POST /acceptance/agents`'s answer. */
interface AcceptanceAgentAnswer {
  readonly name: string;
  readonly token: string;
}

/** `POST /acceptance/repos`'s answer: where to clone. */
interface AcceptanceRepoAnswer {
  readonly url: string;
}

/** One ref update of `GET /acceptance/repos/<name>/log`. */
interface AcceptanceLogEntry {
  /** The agent's bare name for an acceptance agent; anyone else's login; "" for no one. */
  readonly agent: string;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
}

/** A refusal's body. */
interface AcceptanceError {
  readonly error: string;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A refusal in the interface's shape. */
function refuse(status: number, error: string): Response {
  const body: AcceptanceError = { error };
  return json(body, status);
}

const bytesOf = async (s: string): Promise<ArrayBuffer> =>
  await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));

/**
 * Whether `authorization` is `Bearer <token>`. Both sides are hashed first, so the comparison is
 * constant in time whatever the lengths, and timingSafeEqual compares equal-length digests.
 */
async function isAcceptanceAdmin(
  authorization: string | null,
  token: string,
): Promise<boolean> {
  if (authorization === null) return false;
  const presented = /^Bearer (.+)$/i.exec(authorization)?.[1]?.trim();
  if (presented === undefined || presented === "") return false;
  const [a, b] = await Promise.all([bytesOf(presented), bytesOf(token)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The request's body as a JSON object; undefined when it isn't one (the gateway's readJson). */
async function readObject(
  request: Request,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  try {
    const v: unknown = JSON.parse(await request.text());
    return isRecord(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** A repository's name, as the gateway's validRepoName took it (repo's own rule is wider). */
function validRepoName(name: string): boolean {
  return (
    /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(name) && !name.endsWith(".git")
  );
}

/**
 * An acceptance agent's login in the directory: `acceptance-agents/<name>`. auth holds them under a
 * person that owns no repository, so only the grants made here give them any reach.
 */
function agentLogin(name: string): string {
  return ACCEPTANCE_AGENTS + "/" + name;
}

export type {
  AcceptanceAgentAnswer as AgentAnswer,
  AcceptanceRepoAnswer as RepoAnswer,
  AcceptanceLogEntry as LogEntry,
  AcceptanceError as ErrorBody,
};
export {
  ACCEPTANCE_ORG_ID,
  ACCEPTANCE_OWNER,
  MAX_GRANTS,
  agentLogin,
  isAcceptanceAdmin,
  isRecord,
  json,
  readObject,
  refuse,
  validRepoName,
};
