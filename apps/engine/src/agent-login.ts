// A person's claude.ai login, at the door's second host (login.internal), for an agent's container under Remote
// Control (program projects/keys/notebooks/codespace-secrets.md, "The login"). Remote Control won't go through the
// door, so the session's Claude Code holds a real OAuth pair; githostd, outside the agent's sandbox, takes it from
// here before any agent process starts, puts refreshed pairs back, renews the lease each minute and lets it go at
// the end. The sandbox denies this host to the agent's tools (runner-box); gateway.internal never answers these.
//
// The login is the user secret REMOTE_CONTROL_CREDENTIALS_JSON of the person the agent answers to (`.credentials.json`'s
// text), given only when that person turned the agent's Remote Control on. It's kept, with its lease, in that
// person's keys object, sealed to the keys ring (context `codespace-secret a<person> REMOTE_CONTROL_CREDENTIALS_JSON`).
//
//   GET    /claude-login        {claudeAiOauth, generation}, once per container start, and the lease; 404 for anything
//                               later, or when this agent may not hold it; 409 {until} while another start holds it
//   PUT    /claude-login        {claudeAiOauth, generation}: written back into the secret. 204 kept; 200 {kept: false}
//                               when not newer; 200 {claudeAiOauth, generation} reseeded (its person set it anew);
//                               409 lost; 404 may no longer hold it; 410 gone (the secret was deleted)
//   POST   /claude-login/lease  {generation}: 204, or as PUT
//   DELETE /claude-login/lease  204
//
// Only the engine sees the pair in the clear: it opens what githost gives (KEYS_PRIVATE_KEYS) and seals what goes
// back (KEYS_PUBLIC_KEYS). Each route is one call to githost (api: auth's standing, then the person's keys object),
// and a PUT two: a renewal first, which says whose secret it is to seal to, and whether it was set anew meanwhile.
//
// The one-time carry: the login auth's old store holds (sealed under the Claude ring, `claude-login a<owner>`) is
// moved into its person's secret by the first call that finds the person keeps none: githost hands the old box here,
// it's opened with CLAUDE_KEYS and re-sealed to the keys ring in this call, and goes back. Then the call is asked
// again. Nothing here logs a body, and no answer but GET's and a reseed's carries the pair.
import { HttpError } from "@githost/lib/http-error";
import { canSeal, openBox, sealBox } from "@githost/lib/sealed-box";
import * as AgentGithost from "./agent-githost.ts";

/** The door's second host: the login's routes, and nothing else. */
const LOGIN_HOST = "login.internal";

/** The person's secret holding the login: `.credentials.json`'s text. */
const LOGIN_NAME = "REMOTE_CONTROL_CREDENTIALS_JSON";

/** A PUT's body, at most: a pair is a few hundred bytes. */
const MAX_PAIR = 16_384;

/** `claudeAiOauth` as Claude Code keeps it in `.credentials.json`: the fields the store reads, and the rest as they are. */
interface LoginPair {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly [field: string]: unknown;
}

/** What a door call knows: whose container, which start of it, and the instance's settings. */
interface LoginEgress {
  readonly of: AgentGithost.Of;
  readonly boot: string;
  readonly githost: AgentGithost.Githost;
}

/** What the old store's box is bound to: as auth's claude.ts loginContext. Only the carry opens one. */
const oldContext = (ownerId: number): string =>
  "claude-login a" + String(ownerId);

/** `claudeAiOauth`, read with care; undefined for anything else. */
function pairOf(v: unknown): LoginPair | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const accessToken: unknown = Reflect.get(v, "accessToken");
  const refreshToken: unknown = Reflect.get(v, "refreshToken");
  const expiresAt: unknown = Reflect.get(v, "expiresAt");
  if (
    typeof accessToken !== "string" ||
    accessToken === "" ||
    typeof refreshToken !== "string" ||
    refreshToken === "" ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  )
    return undefined;
  return {
    ...Object.fromEntries(Object.entries(v)),
    accessToken,
    refreshToken,
    expiresAt,
  };
}

/** The pair in a secret's text: `.credentials.json` whole, or its `claudeAiOauth` alone. */
function pairIn(text: string): LoginPair | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const inner: unknown = Reflect.get(Object(parsed), "claudeAiOauth");
  return pairOf(inner === undefined ? parsed : inner);
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

const notHere = (): Response => json({ message: "Not Found" }, 404);

const away = (message: string): HttpError =>
  new HttpError({ status: 502, message });

/** githost's answer, as JSON; a failure is no answer, and throws. */
async function answerOf(response: Response): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw away("githost answered " + String(response.status));
  }
  return await response.json();
}

const part = (v: unknown, name: string): unknown =>
  Reflect.get(Object(v), name);

/** A container's body: JSON, at most MAX_PAIR. */
async function bodyOf(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_PAIR)
    throw new HttpError({ status: 413, message: "Too large" });
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError({ status: 400, message: "The body isn't JSON" });
  }
}

const generationOf = (body: unknown): number => {
  const g = part(body, "generation");
  if (typeof g !== "number" || !Number.isSafeInteger(g) || g < 1)
    throw new HttpError({
      status: 400,
      message: "generation: the one GET answered",
    });
  return g;
};

const personOf = (answer: unknown): number => {
  const id = part(answer, "personId");
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
    throw away("githost's answer names no person");
  return id;
};

/** The login githost gave, opened: the pair, for githostd's `.credentials.json`. */
async function opened(
  egress: LoginEgress,
  answer: unknown,
): Promise<{ claudeAiOauth: LoginPair; generation: number }> {
  const box = part(answer, "box");
  const generation = part(answer, "generation");
  const open = egress.githost.keys.open;
  if (typeof box !== "string" || typeof generation !== "number")
    throw away("githost's answer has no login");
  if (open === undefined || open === "")
    throw away("This githost can't open a codespace secret");
  const text = await openBox(
    open,
    AgentGithost.secretContext(personOf(answer), LOGIN_NAME),
    box,
  );
  const pair = text === undefined ? undefined : pairIn(text);
  if (pair === undefined) throw away("The kept login isn't a claude.ai login");
  return { claudeAiOauth: pair, generation };
}

/** A lease call's answer, for the container (runner-box's #116 reads exactly these). */
async function heldAnswer(
  egress: LoginEgress,
  answer: unknown,
  put: boolean,
): Promise<Response> {
  switch (part(answer, "kind")) {
    case "held":
      // Kept, or renewed: 204. A PUT that wasn't newer: 200 {kept: false}.
      return put && part(answer, "kept") !== true
        ? json({ kept: false })
        : new Response(null, { status: 204 });
    case "reseeded":
      return json(await opened(egress, answer));
    case "lost":
      return json({ lost: true }, 409);
    case "gone":
      return json({ gone: true }, 410);
    default:
      return notHere();
  }
}

/**
 * The one-time carry of the old store's login into its person's secret (two calls). True when it's done, or the
 * person's own was there already, so the call that found none is asked again; false when githost refused it.
 */
async function carry(egress: LoginEgress): Promise<boolean> {
  const { githost, of, boot } = egress;
  const asked = await answerOf(
    await AgentGithost.callAs(
      githost,
      of,
      "POST",
      "/api/runner/claude-login/carry",
      { boot },
    ),
  );
  if (part(asked, "kind") !== "carry") return false;
  const old = part(asked, "box");
  const personId = personOf(asked);
  if (typeof old !== "string" || !canSeal(githost.keys.seal)) return false;
  const text = await openBox(githost.claudeKeys, oldContext(of.ownerId), old);
  const pair = text === undefined ? undefined : pairOf(JSON.parse(text));
  if (pair === undefined) return false;
  const box = await sealBox(
    githost.keys.seal,
    AgentGithost.secretContext(personId, LOGIN_NAME),
    JSON.stringify({ claudeAiOauth: pair }),
  );
  const done = await answerOf(
    await AgentGithost.callAs(
      githost,
      of,
      "PUT",
      "/api/runner/claude-login/carry",
      { boot, box },
    ),
  );
  return part(done, "kind") === "carried";
}

/** One call to githost's login routes, carrying the old store's login first if that's what it answers. */
async function asked(
  egress: LoginEgress,
  method: "POST" | "PUT",
  path: string,
  body: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const ask = async (): Promise<unknown> =>
    await answerOf(
      await AgentGithost.callAs(egress.githost, egress.of, method, path, {
        ...body,
        boot: egress.boot,
      }),
    );
  const answer = await ask();
  if (part(answer, "kind") !== "carry") return answer;
  if (!(await carry(egress))) return { kind: "refused" };
  const again = await ask();
  return part(again, "kind") === "carry" ? { kind: "refused" } : again;
}

/** A call to login.internal from an agent's container. */
async function login(
  request: Request,
  url: URL,
  egress: LoginEgress,
): Promise<Response> {
  const { githost, of } = egress;
  switch (request.method + " " + url.pathname) {
    case "GET /claude-login": {
      const answer = await asked(
        egress,
        "POST",
        "/api/runner/claude-login",
        {},
      );
      const kind = part(answer, "kind");
      if (kind === "held") return json({ until: part(answer, "until") }, 409);
      if (kind !== "given") return notHere();
      return json(await opened(egress, answer));
    }
    case "PUT /claude-login": {
      const body = await bodyOf(request);
      const generation = generationOf(body);
      const pair = pairOf(part(body, "claudeAiOauth"));
      if (pair === undefined)
        throw new HttpError({
          status: 400,
          message: "claudeAiOauth: {accessToken, refreshToken, expiresAt}",
        });
      if (!canSeal(githost.keys.seal))
        throw away("This githost can't keep a refreshed login");
      // A renewal first: whose secret it is, and whether it was set anew meanwhile (then the new one, not this).
      const renewed = await asked(
        egress,
        "POST",
        "/api/runner/claude-login/lease",
        { generation },
      );
      if (part(renewed, "kind") !== "held")
        return await heldAnswer(egress, renewed, true);
      return await heldAnswer(
        egress,
        await asked(egress, "PUT", "/api/runner/claude-login", {
          generation,
          box: await sealBox(
            githost.keys.seal,
            AgentGithost.secretContext(personOf(renewed), LOGIN_NAME),
            JSON.stringify({ claudeAiOauth: pair }),
          ),
          expiresAt: pair.expiresAt,
        }),
        true,
      );
    }
    case "POST /claude-login/lease":
      return await heldAnswer(
        egress,
        await asked(egress, "POST", "/api/runner/claude-login/lease", {
          generation: generationOf(await bodyOf(request)),
        }),
        false,
      );
    case "DELETE /claude-login/lease": {
      const response = await AgentGithost.callAs(
        githost,
        of,
        "DELETE",
        "/api/runner/claude-login/lease",
        { boot: egress.boot },
      );
      await response.body?.cancel();
      if (!response.ok)
        throw away("githost answered " + String(response.status));
      return new Response(null, { status: 204 });
    }
    default:
      return notHere();
  }
}

export type { LoginEgress as Egress };
export { login, LOGIN_HOST, LOGIN_NAME };
