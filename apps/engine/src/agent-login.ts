// The owner's claude.ai sign-in, at the door's second host (login.internal) for an opted-in agent's container under
// Remote Control (program projects/keys/notebooks/claude-login.md). Remote Control won't go through the door, so
// the session's Claude Code holds a real OAuth pair; githostd, outside the agent's sandbox, takes it from here
// before any agent process starts, puts refreshed pairs back, renews the lease each minute and lets it go at the
// end. The sandbox denies this host to the agent's tools (runner-box); gateway.internal never answers these routes.
//
//   GET    /claude-login        {claudeAiOauth, generation}, once per container start; 404 for anything later, or
//                               when this agent may not hold it; 409 {until} while another agent holds it
//   PUT    /claude-login        {claudeAiOauth, generation}: 204 kept, 200 {kept: false} when not newer; 409 lost
//   POST   /claude-login/lease  {generation}: 204; 409 lost; 404 when it may no longer hold it (drop the file)
//   DELETE /claude-login/lease  204
//
// Only the engine sees the pair in the clear: it seals what goes to auth (CLAUDE_PUBLIC_KEYS, context
// `claude-login a<owner>`) and opens what comes back (CLAUDE_KEYS). Every call carries CLAUDE_LOGIN's digest and
// its pair sealed, so a new CLAUDE_LOGIN re-seeds at auth. Each route is one call to githost (api, then auth at the
// owner). Nothing here logs a body, and no answer but GET's carries the pair.
import { HttpError } from "@githost/lib/http-error";
import { canSeal, openBox, sealBox } from "@githost/lib/sealed-box";
import * as AgentGithost from "./agent-githost.ts";

/** The door's second host: the sign-in's routes, and nothing else. */
const LOGIN_HOST = "login.internal";

/** A PUT's body, at most: a pair is a few hundred bytes. */
const MAX_PAIR = 16_384;

/** `claudeAiOauth` as Claude Code keeps it in `.credentials.json`: the fields the store reads, and the rest as they are. */
interface LoginPair {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly [field: string]: unknown;
}

/** What a door call knows: whose container, which start of it, and the instance's sign-in settings. */
interface LoginEgress {
  readonly of: AgentGithost.Of;
  readonly boot: string;
  readonly githost: AgentGithost.Githost;
}

/** What a login box is bound to: as auth's claude.ts loginContext. */
const contextOf = (ownerId: number): string =>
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

const notHere = (): Response =>
  new Response(JSON.stringify({ message: "Not Found" }), {
    status: 404,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

/**
 * CLAUDE_LOGIN as every call carries it: its digest, its pair sealed, and when that expires. Undefined when this
 * instance keeps no sign-in for this container's owner, or its CLAUDE_LOGIN isn't `{claudeAiOauth}`.
 */
async function seedOf(
  egress: LoginEgress,
): Promise<{ seed: string; box: string; expiresAt: number } | undefined> {
  const { login } = egress.githost;
  if (
    login.text === undefined ||
    login.text === "" ||
    login.account === "" ||
    login.account !== String(egress.of.ownerId) ||
    !canSeal(login.publicKeys)
  )
    return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(login.text);
  } catch {
    return undefined;
  }
  const pair = pairOf(Reflect.get(Object(parsed), "claudeAiOauth"));
  if (pair === undefined) return undefined;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(login.text),
  );
  return {
    seed: [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(""),
    box: await sealBox(
      login.publicKeys,
      contextOf(egress.of.ownerId),
      JSON.stringify(pair),
    ),
    expiresAt: pair.expiresAt,
  };
}

/** githost's answer, as JSON; a failure is no answer, and throws. */
async function answerOf(response: Response): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new HttpError({
      status: 502,
      message: "githost answered " + String(response.status),
    });
  }
  return await response.json();
}

const kindOf = (v: unknown): unknown => Reflect.get(Object(v), "kind");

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
  const g: unknown = Reflect.get(Object(body), "generation");
  if (typeof g !== "number" || !Number.isSafeInteger(g) || g < 1)
    throw new HttpError({
      status: 400,
      message: "generation: the one GET answered",
    });
  return g;
};

/** A lease call's answer, for the container: kept or renewed, lost, or no longer this agent's to hold. */
function heldAnswer(answer: unknown, put: boolean): Response {
  const kind = kindOf(answer);
  if (kind === "held")
    // Kept, or renewed: 204. A PUT that wasn't newer: 200 {kept: false} (githostd's Store::put reads it so).
    return put && Reflect.get(Object(answer), "kept") !== true
      ? json({ kept: false })
      : new Response(null, { status: 204 });
  return kind === "lost" ? json({ lost: true }, 409) : notHere();
}

/** A call to login.internal from an agent's container. */
async function login(
  request: Request,
  url: URL,
  egress: LoginEgress,
): Promise<Response> {
  const seed = await seedOf(egress);
  if (seed === undefined) return notHere();
  const { githost, of } = egress;
  const route = request.method + " " + url.pathname;
  switch (route) {
    case "GET /claude-login": {
      const answer = await answerOf(
        await AgentGithost.callAs(
          githost,
          of,
          "POST",
          "/api/runner/claude-login",
          {
            seed,
            boot: egress.boot,
          },
        ),
      );
      const kind = kindOf(answer);
      if (kind === "held") {
        const until: unknown = Reflect.get(Object(answer), "until");
        return json({ until }, 409);
      }
      if (kind !== "given") return notHere();
      const box: unknown = Reflect.get(Object(answer), "box");
      const generation: unknown = Reflect.get(Object(answer), "generation");
      if (typeof box !== "string" || typeof generation !== "number")
        throw new HttpError({
          status: 502,
          message: "githost's answer has no sign-in",
        });
      const text = await openBox(
        githost.claudeKeys,
        contextOf(of.ownerId),
        box,
      );
      if (text === undefined)
        throw new HttpError({
          status: 502,
          message: "The kept sign-in doesn't open",
        });
      const opened: unknown = JSON.parse(text);
      const pair = pairOf(opened);
      if (pair === undefined)
        throw new HttpError({
          status: 502,
          message: "The kept sign-in isn't a pair",
        });
      return json({ claudeAiOauth: pair, generation });
    }
    case "PUT /claude-login": {
      const body = await bodyOf(request);
      const generation = generationOf(body);
      const pair = pairOf(Reflect.get(Object(body), "claudeAiOauth"));
      if (pair === undefined)
        throw new HttpError({
          status: 400,
          message: "claudeAiOauth: {accessToken, refreshToken, expiresAt}",
        });
      return heldAnswer(
        await answerOf(
          await AgentGithost.callAs(
            githost,
            of,
            "PUT",
            "/api/runner/claude-login",
            {
              seed,
              boot: egress.boot,
              generation,
              box: await sealBox(
                githost.login.publicKeys,
                contextOf(of.ownerId),
                JSON.stringify(pair),
              ),
              expiresAt: pair.expiresAt,
            },
          ),
        ),
        true,
      );
    }
    case "POST /claude-login/lease":
      return heldAnswer(
        await answerOf(
          await AgentGithost.callAs(
            githost,
            of,
            "POST",
            "/api/runner/claude-login/lease",
            {
              seed,
              boot: egress.boot,
              generation: generationOf(await bodyOf(request)),
            },
          ),
        ),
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
        throw new HttpError({
          status: 502,
          message: "githost answered " + String(response.status),
        });
      return new Response(null, { status: 204 });
    }
    default:
      return notHere();
  }
}

export type { LoginEgress as Egress };
export { login, LOGIN_HOST };
