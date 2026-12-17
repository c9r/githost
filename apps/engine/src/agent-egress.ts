// ContainerEgress for an agent's container (container-domain.ts): what answers it at
// http://gateway.internal. The container is on the internet and calls githost's public address as
// anyone does, with the agent's own token; here go only the calls that need something it mustn't hold
// (program projects/runner/notebooks/hosted.md):
//
//   /api/runner/…      the runner protocol, with the engine's claim for this agent's container
//   /claude/v1/…       Claude's API, with the Claude key its owner gave
//   /disk/<name>       the agent's saved home folder, under its own prefix in R2: each object's
//                      SHA-256 checked by R2 as it's written (x-githost-sha256), and an etag with
//                      If-Match / If-None-Match, so a write lands only over the version its writer saw
//   /disk/             the names saved there, a page at a time (?cursor= the last page's), so githostd
//                      can find and delete what a save that failed left behind
//   /codespace/snapshot  POST: the container's filesystem snapshotted for its next start, once its
//                      devcontainer.json is applied up to updateContent (ContainerDomain.snapshot)
//
// Anyone in the container can call these: the agent's code can read all that githostd can. So they
// answer whose container it is (the props, set by ContainerDomain at the start), never what a call
// says, and do only what this one agent may. Whatever credential a call carries is dropped.
//
// Subrequests: the runner protocol 1, the disk 1 (R2, a page of names included), a snapshot 1 (the
// agent's ContainerDomain, which makes the platform's one call), Claude 3 (may it, the call, and what it used,
// told after the answer ends).
import * as AgentLogin from "./agent-login.ts";
import type { R2Bucket, R2Object } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as AgentGithost from "./agent-githost.ts";
import type { Snapped } from "./container-domain.ts";
import { GATEWAY_HOST } from "./agent-start.ts";
import * as ClaudeUsage from "./claude-usage.ts";
import * as Door from "./door.ts";

/**
 * The runner protocol, without CI's part, and without what's the engine's own: `claude`, whose answer
 * holds the key, and `ended`, which starts the container again.
 */
const RUNNER_CALLS: Door.Place["calls"] = [
  ["GET", /^\/api\/runner$/],
  ["POST", /^\/api\/runner\/jobs\/take$/],
  ["POST", /^\/api\/runner\/jobs\/[A-Za-z0-9_-]+\/ack$/],
  ["POST", /^\/api\/runner\/report$/],
  ["POST", /^\/api\/runner\/sessions\/[A-Za-z0-9_-]+\/(?:state|token)$/],
  ["PUT", /^\/api\/runner\/sessions\/[A-Za-z0-9_-]+\/transcript$/],
];
const RUNNER_HEADERS = [
  "accept",
  "content-length",
  "content-type",
  "user-agent",
];

/** What Claude Code calls, and nothing that makes or shows a key, a file or a batch. */
const CLAUDE_CALLS: Door.Place["calls"] = [
  ["POST", /^\/v1\/messages$/],
  ["POST", /^\/v1\/messages\/count_tokens$/],
  ["GET", /^\/v1\/models(?:\/[A-Za-z0-9._-]+)?$/],
];
const CLAUDE_HEADERS = [
  "accept",
  "anthropic-",
  "content-length",
  "content-type",
  "user-agent",
  "x-app",
  "x-claude-code-",
  "x-stainless-",
];

/** A saved object's name: one segment, so nothing in it climbs out of the prefix. */
const DISK_NAME = /^\/disk\/([A-Za-z0-9][A-Za-z0-9._-]{0,199})$/;

interface AgentEgress {
  readonly of: AgentGithost.Of;
  /**
   * This start of the container (ContainerDomain's); absent for one started before starts had one,
   * whose intercept a deploy carried over with its old props: it may do everything but sign in.
   */
  readonly boot: string | undefined;
  readonly githost: AgentGithost.Githost;
  /** Agents' saved folders. */
  readonly folders: R2Bucket;
  /** Work that goes on after the answer: what a call to Claude used, told to githost. */
  readonly afterwards: (work: Promise<unknown>) => void;
  /** This container's filesystem snapshotted by its ContainerDomain: its size, and how long it took. */
  readonly snapshot: () => Promise<Snapped>;
}

/** Where the saved folder of the agent whose container is `runnerId` is kept. */
const prefixOf = (runnerId: string): string => runnerId + "/";

const notServed = (): HttpError =>
  new HttpError({
    status: 404,
    type: "agent-egress",
    message:
      "gateway.internal answers /api/runner, /claude, /disk and /codespace/snapshot; call githost by its public address",
  });

/** The runner protocol: githostd's calls, as this container's runner. */
async function runner(
  request: Request,
  url: URL,
  egress: AgentEgress,
): Promise<Response> {
  const place: Door.Place = {
    origin: egress.githost.origin,
    calls: RUNNER_CALLS,
    headers: RUNNER_HEADERS,
  };
  if (!Door.allows(place, request.method, url.pathname)) throw notServed();
  return await Door.passOn(
    place,
    request,
    {
      who: "agent " + String(egress.of.agentId),
      path: url.pathname,
      search: url.search,
      add: await AgentGithost.claimOf(egress.githost, egress.of),
      using: "container-claim",
      hide: [],
    },
    egress.githost.send,
  );
}

/**
 * An error as Claude's API words one, so Claude Code shows its message. It tries again for about an
 * hour after a 401, 403, 429 or 5xx, with the container up, and ends its turn at a 400: so what trying
 * again can't change is a 400, and what it might is a 503.
 */
function claudeError(status: number, type: string, message: string): Response {
  return Response.json({ type: "error", error: { type, message } }, { status });
}

/** A call to Claude on the owner's key, once githost says this agent may. */
async function claude(
  request: Request,
  url: URL,
  egress: AgentEgress,
): Promise<Response> {
  const place: Door.Place = {
    origin: egress.githost.claudeApi,
    calls: CLAUDE_CALLS,
    headers: CLAUDE_HEADERS,
  };
  const path = url.pathname.slice("/claude".length);
  if (!Door.allows(place, request.method, path)) {
    await request.body?.cancel();
    return claudeError(
      404,
      "not_found_error",
      "githost passes on messages, token counts and models, and not this call",
    );
  }
  // A message call names itself: githost says whose budget lets it go, and what it used is told there.
  const call = crypto.randomUUID();
  const message =
    path === "/v1/messages" ? await messageOf(request) : undefined;
  if (message === "too large")
    return claudeError(
      413,
      "request_too_large",
      "A message's body is at most " +
        String(MESSAGE_MOST / 1024 / 1024) +
        " MB, as Claude's own API takes",
    );
  let spend: AgentGithost.Spend;
  try {
    spend = await AgentGithost.spendOf(
      egress.githost,
      egress.of,
      message === undefined ? undefined : call,
    );
  } catch (error) {
    console.error("agent-egress: may it spend", egress.of.agentId, error);
    if (!request.bodyUsed) await request.body?.cancel();
    // Claude Code tries again after a 503, and it's githost that's away, not the key.
    return claudeError(
      503,
      "api_error",
      "githost couldn't check this agent's Claude key. Try again shortly",
    );
  }
  if (!spend.may) {
    if (!request.bodyUsed) await request.body?.cancel();
    return claudeError(400, "invalid_request_error", spend.message);
  }
  const answer = await Door.passOn(
    place,
    message === undefined ? request : resent(request, message),
    {
      who: "agent " + String(egress.of.agentId),
      path,
      search: url.search,
      add:
        spend.kind === "key"
          ? { "x-api-key": spend.key }
          : { authorization: "Bearer " + spend.key },
      using: "claude-" + spend.kind,
      hide: [spend.key],
    },
    egress.githost.send,
  );
  // Anthropic refused the key itself, which stays refused until someone gives another: its own words,
  // as a 400 (claudeError).
  if (answer.status === 401 || answer.status === 403)
    return new Response(answer.body, { status: 400, headers: answer.headers });
  return message !== undefined && answer.ok
    ? counted(answer, egress, { call, budgetId: spend.budgetId, message })
    : answer;
}

/**
 * The most a message's body may be: Claude's own API refuses more. It's held in memory while it's read
 * for what it asks, so this bounds what one call can take of the isolate's 128 MB.
 */
const MESSAGE_MOST = 32 * 1024 * 1024;

/** A message call's body, read whole: its text, and what it asks, when that can be read. */
interface Message {
  readonly text: string;
  readonly asks:
    | {
        readonly model: string;
        /** The most output tokens it may be answered with. */
        readonly maxTokens: number;
      }
    | undefined;
}

/**
 * The body of a POST /v1/messages; asks undefined when it doesn't read (Anthropic refuses it), and
 * "too large" past MESSAGE_MOST, by its stated length before it's read, or by what it came to.
 */
async function messageOf(request: Request): Promise<Message | "too large"> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MESSAGE_MOST) {
    await request.body?.cancel();
    return "too large";
  }
  const text = await request.text();
  if (text.length > MESSAGE_MOST) return "too large";
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { text, asks: undefined };
  }
  const model: unknown = Reflect.get(Object(json), "model");
  const maxTokens: unknown = Reflect.get(Object(json), "max_tokens");
  return {
    text,
    asks:
      typeof model === "string" &&
      typeof maxTokens === "number" &&
      Number.isSafeInteger(maxTokens) &&
      maxTokens > 0
        ? { model, maxTokens }
        : undefined,
  };
}

/** The call as it goes to Claude: its body as sent. */
function resent(request: Request, { text }: Message): Request {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: text,
  });
}

/** A message call that went: its id, the budget that let it go, and what it asked. */
interface Went {
  readonly call: string;
  readonly budgetId: number | undefined;
  readonly message: Message;
}

/**
 * A message's answer passed on as it comes, and what Claude says it used told to githost once it
 * ends: the agent's spend. A failed tell is logged, and the call isn't counted.
 *
 * An answer cut off on its way (the client gone, the connection broken) was still written, and billed,
 * so it's counted too: a stream at what it reckons its text came to, and a whole message that couldn't
 * be read at all at the most it could have written. Only an answer that said nothing of a model when it
 * ended, or a stream cut before it began, isn't.
 */
function counted(
  answer: Response,
  egress: AgentEgress,
  { call, budgetId, message }: Went,
): Response {
  if (answer.body === null) return answer;
  const type = answer.headers.get("content-type") ?? "";
  const { body, used, ended } = ClaudeUsage.reading(answer.body, type);
  egress.afterwards(
    Promise.all([used, ended]).then(async ([read, whole]) => {
      const usage = owed(
        read,
        whole,
        type.includes("text/event-stream"),
        message,
      );
      if (usage === undefined) return;
      try {
        await AgentGithost.used(egress.githost, egress.of, {
          call,
          budgetId,
          at: Date.now(),
          usage,
        });
      } catch (error) {
        console.error(
          JSON.stringify({
            event: "claude-used",
            agent: egress.of.agentId,
            call,
            usage,
            error: String(error),
          }),
        );
      }
    }),
  );
  return new Response(body, {
    status: answer.status,
    statusText: answer.statusText,
    headers: answer.headers,
  });
}

/**
 * What a call is counted at: what its answer said it used, read whole; for one cut off, that with its
 * output no more than it could have written (its max_tokens); and for a whole message that couldn't be
 * read, all it could have written. Undefined when there's nothing to count.
 */
function owed(
  read: ClaudeUsage.Used | undefined,
  whole: boolean,
  streamed: boolean,
  { asks }: Message,
): ClaudeUsage.Used | undefined {
  if (whole || asks === undefined) return read;
  if (read !== undefined)
    return { ...read, output: Math.min(read.output, asks.maxTokens) };
  if (streamed) return undefined;
  return {
    model: asks.model,
    input: 0,
    output: asks.maxTokens,
    cacheCreation: 0,
    cacheRead: 0,
    cacheCreation1h: 0,
  };
}

/** The object's SHA-256, hex: sent with a write, and answered with a read of one written so. */
const SHA256 = "x-githost-sha256";

const hexOf = (b: ArrayBuffer): string =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** The most names a page of the saved folder lists: R2's own most. */
const LIST_PAGE = 1000;

/** A page of the names in the agent's saved folder, from `?cursor=`. One R2 call. */
async function diskNames(
  request: Request,
  url: URL,
  egress: AgentEgress,
): Promise<Response> {
  if (request.method !== "GET")
    throw new HttpError({ status: 405, type: "method", message: "GET" });
  const prefix = prefixOf(egress.of.runnerId);
  const cursor = url.searchParams.get("cursor");
  const page = await egress.folders.list({
    prefix,
    limit: LIST_PAGE,
    ...(cursor === null ? {} : { cursor }),
  });
  return Response.json({
    names: page.objects.map((o) => o.key.slice(prefix.length)),
    cursor: page.truncated ? page.cursor : null,
  });
}

/** One object of the agent's saved folder: read, written whole, or deleted. One R2 call. */
async function disk(
  request: Request,
  url: URL,
  egress: AgentEgress,
): Promise<Response> {
  if (url.pathname === "/disk/") return await diskNames(request, url, egress);
  const name = DISK_NAME.exec(url.pathname)?.[1];
  if (name === undefined) throw notServed();
  const key = prefixOf(egress.of.runnerId) + name;
  switch (request.method) {
    case "GET": {
      const found = await egress.folders.get(key);
      if (found === null)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "Nothing is saved by that name",
        });
      const sha256 = found.checksums.sha256;
      return new Response(found.body, {
        headers: {
          "content-length": String(found.size),
          "content-type": "application/octet-stream",
          etag: found.httpEtag,
          // What R2 checked as it took the object: the container checks what it got against it.
          ...(sha256 === undefined ? {} : { [SHA256]: hexOf(sha256) }),
        },
      });
    }
    case "PUT": {
      // R2 takes a stream only with its length. An empty object has no body.
      if (
        request.body !== null &&
        request.headers.get("content-length") === null
      ) {
        await request.body.cancel();
        throw new HttpError({
          status: 411,
          type: "length-required",
          message: "Say how long it is (Content-Length)",
        });
      }
      // R2 refuses bytes that aren't what the container hashed: nothing damaged on the way is kept.
      const sha256 = request.headers.get(SHA256);
      if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) {
        await request.body?.cancel();
        throw new HttpError({
          status: 400,
          type: "contract",
          message: SHA256 + " is 64 lowercase hex digits",
        });
      }
      // Written only over the version the container last saw (or only where there's none), so two
      // containers saving one agent can't both win: githostd's manifest (memory.rs).
      const onlyIf = new Headers();
      for (const h of ["if-match", "if-none-match"]) {
        const v = request.headers.get(h);
        if (v !== null) onlyIf.set(h, v);
      }
      let put: R2Object | null;
      try {
        // put with onlyIf answers null when the condition fails: called apart, its overload says so.
        const hashed = sha256 === null ? {} : { sha256 };
        put =
          [...onlyIf.keys()].length === 0
            ? await egress.folders.put(key, request.body, hashed)
            : await egress.folders.put(key, request.body, {
                ...hashed,
                onlyIf,
              });
      } catch (e) {
        if (sha256 === null) throw e;
        throw new HttpError({
          status: 422,
          type: "damaged",
          message: `Not kept: R2 didn't take it as the bytes hashed (${e instanceof Error ? e.message : String(e)})`,
        });
      }
      if (put === null)
        throw new HttpError({
          status: 412,
          type: "precondition",
          message: "Not kept: it was written since by someone else",
        });
      return new Response(null, {
        status: 204,
        headers: { etag: put.httpEtag },
      });
    }
    case "DELETE":
      await egress.folders.delete(key);
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 405,
        type: "method",
        message: "GET, PUT or DELETE",
      });
  }
}

/** An agent's container's call to gateway.internal, or to login.internal for the owner's sign-in. */
async function agentEgress(
  request: Request,
  egress: AgentEgress,
): Promise<Response> {
  const url = new URL(request.url);
  try {
    // The owner's sign-in has a host of its own, which an RC session's sandbox denies to the agent's tools.
    if (url.hostname === AgentLogin.LOGIN_HOST) {
      const { boot } = egress;
      if (boot === undefined)
        throw new HttpError({
          status: 404,
          message: "This container's start can't be given the sign-in",
        });
      return await AgentLogin.login(request, url, { ...egress, boot });
    }
    if (url.hostname !== GATEWAY_HOST) throw notServed();
    if (url.pathname.startsWith("/claude/"))
      return await claude(request, url, egress);
    if (url.pathname.startsWith("/disk/"))
      return await disk(request, url, egress);
    if (url.pathname === "/codespace/snapshot") {
      if (request.method !== "POST")
        throw new HttpError({ status: 405, type: "method", message: "POST" });
      await request.body?.cancel();
      const snapped = await egress.snapshot();
      if (snapped.kind === "refused")
        throw new HttpError({
          status: 409,
          type: "not-running",
          message: snapped.message,
        });
      return Response.json({ size: snapped.size, ms: snapped.ms });
    }
    return await runner(request, url, egress);
  } catch (error) {
    if (!request.bodyUsed) await request.body?.cancel();
    throw error;
  }
}

export type { AgentEgress as Egress };
export { agentEgress, prefixOf };
