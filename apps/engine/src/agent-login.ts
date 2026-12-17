// The owner's claude.ai sign-in, at the door's second host (login.internal) for an opted-in agent's container under
// Remote Control (program projects/keys/notebooks/claude-login.md). Remote Control won't go through the door, so
// the session's Claude Code holds a real OAuth pair; githostd, outside the agent's sandbox, takes it from here
// before any agent process starts, puts refreshed pairs back, renews the lease each minute and lets it go at the
// end. The sandbox denies this host to the agent's tools (runner-box); gateway.internal never answers these routes.
//
//   GET    /claude-login        {claudeAiOauth, generation}, once per container start; 404 for anything later, or
//                               when this agent may not hold it; 409 {until} while another agent holds it
//   PUT    /claude-login        {claudeAiOauth, generation}: 204 kept, 200 {kept: false} when not newer
//   POST   /claude-login/lease  {generation}: 204 renewed
//   DELETE /claude-login/lease  204
//
// PUT and the lease answer alike besides: 200 {claudeAiOauth, generation} when a person set a new sign-in since
// (reseeded: githostd takes it in place of its own, told from {kept: false} by its claudeAiOauth); 409 {lost: true}
// when this start no longer holds the lease; 410 {gone: true} when no sign-in is kept any more (end the session);
// 404 when this agent may no longer hold it (drop the file).
//
// A person sets the sign-in in githost; the engine keeps none and seeds nothing. Only the engine sees the pair in
// the clear: it seals what goes to auth (CLAUDE_PUBLIC_KEYS, context `claude-login a<owner>`) and opens what comes
// back (CLAUDE_KEYS). Without CLAUDE_PUBLIC_KEYS every route is 404; who may hold the sign-in is auth's to say.
// Each route is one call to githost (api, then auth at the owner). Nothing here logs a body, and no answer but
// GET's and a reseeded one carries the pair.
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

/**
 * A given or reseeded answer, for the container: its box opened, `{claudeAiOauth, generation}`. Throws when githost
 * sent no sign-in, or one that doesn't open to a pair.
 */
async function openedOf(
  egress: LoginEgress,
  answer: unknown,
): Promise<Response> {
  const box: unknown = Reflect.get(Object(answer), "box");
  const generation: unknown = Reflect.get(Object(answer), "generation");
  if (typeof box !== "string" || typeof generation !== "number")
    throw new HttpError({
      status: 502,
      message: "githost's answer has no sign-in",
    });
  const text = await openBox(
    egress.githost.claudeKeys,
    contextOf(egress.of.ownerId),
    box,
  );
  if (text === undefined)
    throw new HttpError({
      status: 502,
      message: "The kept sign-in doesn't open",
    });
  let opened: unknown;
  try {
    opened = JSON.parse(text);
  } catch {
    opened = undefined;
  }
  const pair = pairOf(opened);
  if (pair === undefined)
    throw new HttpError({
      status: 502,
      message: "The kept sign-in isn't a pair",
    });
  return json({ claudeAiOauth: pair, generation });
}

/**
 * A lease call's answer, for the container: kept or renewed, a new sign-in in its place, lost, gone, or no longer
 * this agent's to hold.
 */
async function heldAnswer(
  egress: LoginEgress,
  answer: unknown,
  put: boolean,
): Promise<Response> {
  switch (kindOf(answer)) {
    case "held":
      // Kept, or renewed: 204. A PUT that wasn't newer: 200 {kept: false} (githostd's Store::put reads it so).
      return put && Reflect.get(Object(answer), "kept") !== true
        ? json({ kept: false })
        : new Response(null, { status: 204 });
    case "reseeded":
      return await openedOf(egress, answer);
    case "lost":
      return json({ lost: true }, 409);
    case "gone":
      return json({ gone: true }, 410);
    default:
      return notHere();
  }
}

/** A call to login.internal from an agent's container. */
async function login(
  request: Request,
  url: URL,
  egress: LoginEgress,
): Promise<Response> {
  const { githost, of } = egress;
  if (!canSeal(githost.login.publicKeys)) return notHere();
  const route = request.method + " " + url.pathname;
  switch (route) {
    case "GET /claude-login": {
      const answer = await answerOf(
        await AgentGithost.callAs(
          githost,
          of,
          "POST",
          "/api/runner/claude-login",
          { boot: egress.boot },
        ),
      );
      const kind = kindOf(answer);
      if (kind === "held") {
        const until: unknown = Reflect.get(Object(answer), "until");
        return json({ until }, 409);
      }
      return kind === "given" ? await openedOf(egress, answer) : notHere();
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
      return await heldAnswer(
        egress,
        await answerOf(
          await AgentGithost.callAs(
            githost,
            of,
            "PUT",
            "/api/runner/claude-login",
            {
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
      return await heldAnswer(
        egress,
        await answerOf(
          await AgentGithost.callAs(
            githost,
            of,
            "POST",
            "/api/runner/claude-login/lease",
            {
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
