// git's smart HTTP (program projects/platform/notebooks/git-port.md): who's asking, what they asked,
// and repo's answer in git's words. Everything it calls comes in as GitDeps, so the tests drive it
// with repo's fixtures and a fake auth; index.ts builds the real ones from the Worker's env.
import type {
  FetchHead,
  FetchLine,
  PacksClient,
  RefsResult,
  Refused,
  RepoName,
} from "@githost/repo/packs";
import {
  Framed,
  infoRefsBody,
  isFetchLine,
  isReceiveLine,
  ListTooLong,
  lsRefsBody,
  readReceive,
  readUpload,
  type ReceiveCall,
  refsForInfo,
  refsForLsRefs,
  renderFetch,
  renderReceive,
  sidebandMax,
  type Service,
  type Slicer,
} from "./protocol.ts";
import { pkt, reportStatus, WireError } from "./wire/wire.ts";
import {
  VERIFY_PERIOD_S,
  CREDENTIAL_PERIOD_S,
  GIT_LIMIT,
  GIT_STARTS,
  GIT_PERIOD_S,
} from "@githost/lib/shed";
import { isSeal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Fetcher } from "@cloudflare/workers-types";

/** RepoService calls per request at most: the first, then grant-pending's waits and one retry with a fresh seal (grant-stale, or repo refusing a cached seal). */
export const MAX_REPO_CALLS = 3;

/** The longest git waits on one grant-pending, in seconds, whatever Retry-After says. */
const MAX_PENDING_WAIT_S = 2;

/** The largest upload-pack request git reads whole: wants and haves, never a pack. */
export const MAX_UPLOAD_REQUEST = 16 * 1024 * 1024;

/** `/<name>.git/…` (the acceptance org's) or `/<owner>/<name>.git/…`; `.git` optional. */
const GIT_PATH =
  /^\/([^/]+?)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

/** What auth's verify answered for a credential: a seal, or a refusal (bad credential, its agent ended, or rate). */
export type Verified =
  | { readonly seal: string; readonly exp: number }
  | { readonly refused: "credential" }
  | { readonly refused: "ended"; readonly message: string }
  | { readonly refused: "rate"; readonly retryAfter: number };

/**
 * What charging a request served on a cached seal answered (auth's POST /service/rate/charge):
 * charged, refused by the account's limits (with how long to wait), the credential no longer
 * stands (revoked, expired, its account ended), or only the seal is old: its agent's grant changed
 * since, and the credential may well stand.
 */
export type Charged =
  | { readonly charged: true }
  | { readonly refused: "rate"; readonly retryAfter: number }
  | { readonly refused: "credential" }
  | { readonly refused: "grant-stale" };

/** Everything git calls, given. */
export interface GitDeps {
  readonly repo: Fetcher;
  readonly packs: PacksClient;
  /** auth's verify of a raw credential, for `aud: ["repo"]`. */
  verify(credential: string, rid: string): Promise<Verified>;
  /** git's service claim to repo for `purpose`, on `seal` or for a signed-out caller. */
  claim(
    purpose: "fetch" | "push",
    seal: string | null,
    rid: string,
  ): Promise<string>;
  /**
   * Anonymous git's own per-IP limiters: `start` a GET info/refs, which begins a conversation
   * (GitStartLimiter), else a POST (GitLimiter). False when it sheds.
   */
  admitAnonymous(ip: string | null, start: boolean): Promise<boolean>;
  /** The per-IP limiter for checking a credential, apart from anonymous probes: false when it sheds. */
  admitVerify(ip: string | null): Promise<boolean>;
  /** A verified (seal-cached) credential's own bucket: false when it sheds. */
  admitCredential(credential: string): Promise<boolean>;
  /**
   * Charge a request served on `seal`, cached for `credential`, to its account, as verify charged
   * the first: main charged every git request, so the limits and an owner's caps hold however warm
   * the seal cache is, and a credential that no longer stands stops on its next request.
   */
  chargeSeal(credential: string, seal: string, rid: string): Promise<Charged>;
  /** The seal cached for a credential, if still good. */
  cachedSeal(credential: string): Promise<string | undefined>;
  cacheSeal(credential: string, seal: string, exp: number): Promise<void>;
  dropSeal(credential: string): Promise<void>;
  /** Wait `ms` (grant-pending's Retry-After). */
  wait(ms: number): Promise<void>;
  /**
   * A body in the slices every later hop reads it in: the Worker's 1 MiB `readAtLeast` slices
   * (sliced.ts), which workerd alone has; AS_IT_ARRIVES elsewhere. A push is sliced before it's
   * counted, repo's answers after their lines (Framed).
   */
  readonly slices: Slicer;
}

/** Who the request is from, once git knows. */
interface CredentialCaller {
  readonly kind: "credential";
  readonly credential: string;
  seal: string;
  /** The seal came from this isolate's cache, not from auth's verify for this request. */
  cached: boolean;
}

type Caller = { readonly kind: "anonymous" } | CredentialCaller;

const NO_CACHE = { "cache-control": "no-cache" } as const;

/** git's 401; on a credential's refusal, git prints the body. */
export function challenge(message = "authentication required"): Response {
  return new Response(`${message}\n`, {
    status: 401,
    headers: { "www-authenticate": 'Basic realm="githost", charset="UTF-8"' },
  });
}

function text(status: number, body: string): Response {
  return new Response(`${body}\n`, { status, headers: NO_CACHE });
}

/** Seconds git is told to wait on a 429 that names none. */
const RATE_RETRY_S = 60;

/** Seconds git is told to wait on a 503 that names none. */
export const UNAVAILABLE_RETRY_S = 5;

/** A Durable Object error the runtime marks as worth retrying: an overloaded or resetting object. */
function retryableObjectError(e: Error): boolean {
  return (
    ("overloaded" in e && e.overloaded === true) ||
    ("retryable" in e && e.retryable === true)
  );
}

/** git's 503: try again in `wait` seconds, with words git prints. */
function unavailable(message: string, wait: number): Response {
  return new Response(`${message}\n`, {
    status: 503,
    headers: {
      "retry-after": String(wait),
      "content-type": "text/plain; charset=utf-8",
      ...NO_CACHE,
    },
  });
}

const BUSY =
  "githost is busy with this repository just now. Try again shortly.";

/**
 * What git answers for an error a call threw. A refusal keeps its status and says why, so git
 * prints the reason rather than "500": a 4xx from auth or repo (403 agent-stopped, say) as given,
 * 429 with its Retry-After, and 401 as git's challenge with auth's words. A repository that is busy
 * rather than broken is a 503 with Retry-After, so the client can try again: a 503 (a seal a Worker
 * can't open while a deploy changes over, or lib's domain-fetch finding an object overloaded), a
 * 502 or 504 (a hop that failed or timed out), or a Durable Object error the runtime marks
 * overloaded or retryable. Anything else is a 500.
 */
export function failedResponse(e: unknown): Response {
  if (!(e instanceof Error)) return text(500, "internal error");
  if (!(e instanceof HttpError))
    return retryableObjectError(e)
      ? unavailable(BUSY, UNAVAILABLE_RETRY_S)
      : text(500, "internal error");
  if (e.status === 503)
    return unavailable(e.message, e.retryAfter ?? UNAVAILABLE_RETRY_S);
  if (e.status === 502 || e.status === 504)
    return unavailable(BUSY, e.retryAfter ?? UNAVAILABLE_RETRY_S);
  if (e.status === 401) return challenge(e.message);
  if (e.status === 429) return tooMany(e.retryAfter ?? RATE_RETRY_S, e.message);
  if (e.status >= 400 && e.status < 500) return text(e.status, e.message);
  return text(500, "internal error");
}

/**
 * The credential a request presents, as main's credentials.ts reads one: `Authorization: Basic`'s
 * password (or the username when it's empty: a token alone), `Bearer <t>` or `token <t>`. null:
 * none, a signed-out caller. "malformed": a header nothing reads (another scheme, bad base64, a
 * blank token, MALFORMED), challenged rather than taken as signed out.
 */
export const MALFORMED = Symbol("malformed");

export function basicCredential(
  req: Request,
): string | null | typeof MALFORMED {
  const h = req.headers.get("authorization");
  if (h === null || h.trim() === "") return null;
  const bearer = /^(?:Bearer|token)\s+(\S+)\s*$/i.exec(h);
  if (bearer?.[1] !== undefined) return bearer[1];
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(h);
  if (m?.[1] === undefined) return MALFORMED;
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
  } catch {
    return MALFORMED;
  }
  const colon = decoded.indexOf(":");
  const user = colon < 0 ? decoded : decoded.slice(0, colon);
  const pass = colon < 0 ? "" : decoded.slice(colon + 1);
  const credential = pass !== "" ? pass : user;
  return credential === "" ? null : credential;
}

/** The seals repo hands to clients, which git takes as credentials: a job's token and a dispatch's. */
const SEALS_HANDED_OUT: ReadonlySet<string> = new Set(["job", "dispatch"]);

/**
 * The claims kind a seal says it carries, read without verifying: only which way it goes, never
 * what it may do (repo verifies it). null when it can't be read.
 */
export function unverifiedKind(seal: string): string | null {
  const sub = unverifiedSubject(seal);
  return sub !== null && typeof sub.kind === "string" ? sub.kind : null;
}

/** A seal's subject, read without verifying; null when it can't be read. */
function unverifiedSubject(seal: string): Record<string, unknown> | null {
  const payload = seal.split(".")[1];
  if (payload === undefined) return null;
  try {
    const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const v: unknown = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(
          atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)),
          (c) => c.charCodeAt(0),
        ),
      ),
    );
    const sub: unknown = isObject(v) ? v.sub : undefined;
    return isObject(sub) ? sub : null;
  } catch {
    return null;
  }
}

/** Who made a request, for its log line: never its credential. */
interface LoggedCaller {
  readonly caller: string;
  readonly id: number | null;
  readonly login: string | null;
  readonly owner: number | null;
}

const callers = new WeakMap<Request, LoggedCaller>();

/**
 * Who made `req`, once serveGit knew: from the seal auth signed for it, read without verifying
 * (auth or repo verifies it; this only names it in a log), or a job's or dispatch's kind.
 */
export function loggedCaller(req: Request): LoggedCaller {
  return (
    callers.get(req) ?? {
      caller: "unauthenticated",
      id: null,
      login: null,
      owner: null,
    }
  );
}

function noteCaller(req: Request, caller: Caller): void {
  const sub =
    caller.kind === "credential" ? unverifiedSubject(caller.seal) : null;
  callers.set(req, {
    caller:
      caller.kind === "anonymous"
        ? "anonymous"
        : typeof sub?.kind === "string"
          ? sub.kind
          : "credential",
    id: typeof sub?.id === "number" ? sub.id : null,
    login: typeof sub?.login === "string" ? sub.login : null,
    owner: typeof sub?.owner === "number" ? sub.owner : null,
  });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** Which repository, and which of git's three requests; null for anything else. */
export function gitRoute(url: URL): {
  repo: RepoName;
  rest: "info/refs" | "git-upload-pack" | "git-receive-pack";
} | null {
  const m = GIT_PATH.exec(url.pathname);
  if (m === null) return null;
  const [, a, b, rest] = m;
  if (
    a === undefined ||
    b === undefined ||
    (rest !== "info/refs" &&
      rest !== "git-upload-pack" &&
      rest !== "git-receive-pack")
  )
    return null;
  let first: string;
  let second: string;
  try {
    first = decodeURIComponent(a);
    second = decodeURIComponent(b);
  } catch {
    return null;
  }
  return {
    repo: { owner: first, name: second },
    rest,
  };
}

/** A refusal as git shows it: auth's asks for credentials, the rest are text git prints. */
function refusedResponse(r: Refused, caller: Caller): Response {
  switch (r.refused) {
    case "auth":
      return challenge();
    case "not-found":
      // A signed-out caller is asked for credentials: a private repository reads as missing until then.
      return caller.kind === "anonymous"
        ? challenge()
        : text(404, "repository not found");
    case "forbidden":
      return text(403, r.message);
    case "grant-stale":
      // Only after the one retry: the agent's grant changed again, or it was stopped.
      return challenge();
    case "grant-pending":
      // The owner's change is still reaching the repository: the client may try again shortly.
      return new Response(`${r.message}\n`, {
        status: 503,
        headers: {
          "retry-after": String(r.retryAfter ?? MAX_PENDING_WAIT_S),
          ...NO_CACHE,
        },
      });
  }
}

/** repo's refusal of a cached seal itself, kept to throw as it came if a fresh seal can't be had. */
class SealRefused {
  constructor(readonly error: HttpError) {}
}

/**
 * A 401 that says the seal git sent is no good in itself (its signature, its shape, its expiry),
 * which a fresh seal from auth may cure, as against the credential or the grant behind it.
 */
function isSealRefusal(e: unknown): e is HttpError {
  return (
    e instanceof HttpError &&
    e.status === 401 &&
    (e.type === "claims-invalid" || e.type === "claims-expired")
  );
}

/** Handle one git request. `rid` names it in logs and claims. */
export async function serveGit(
  req: Request,
  deps: GitDeps,
  rid: string,
): Promise<Response> {
  const url = new URL(req.url);
  const route = gitRoute(url);
  if (route === null) return text(404, "not found");
  let service: Service;
  if (route.rest === "info/refs") {
    if (req.method !== "GET") return text(405, "method not allowed");
    const s = url.searchParams.get("service");
    if (s !== "git-upload-pack" && s !== "git-receive-pack")
      return text(403, "only the smart HTTP protocol is supported");
    service = s === "git-upload-pack" ? "upload-pack" : "receive-pack";
  } else {
    if (req.method !== "POST") return text(405, "method not allowed");
    service = route.rest === "git-upload-pack" ? "upload-pack" : "receive-pack";
  }

  // A push without credentials only earns git's challenge: git probes anonymously first and sends
  // its stored credential after the 401. The probe does no work, so it spends nothing: no limiter
  // is charged and nothing is asked. Only a header that isn't there skips identify; a malformed one
  // is challenged there.
  if (service === "receive-pack" && req.headers.get("authorization") === null) {
    await req.body?.cancel();
    return challenge();
  }
  let caller;
  try {
    caller = await identify(req, deps, rid, route.rest === "info/refs");
  } catch (e) {
    // A push refused at the charge (an agent stopped, say): told in its report, as below.
    const failed = failedResponse(e);
    if (route.rest !== "git-receive-pack" || failed.status === 401) throw e;
    if (failed.status >= 500) console.error(`git: a push failed (${rid}):`, e);
    return await refusedPushBefore(req, deps.slices, route.repo, failed);
  }
  if (caller instanceof Response) {
    if (route.rest === "git-receive-pack" && caller.status !== 401)
      return await refusedPushBefore(req, deps.slices, route.repo, caller);
    await req.body?.cancel();
    return caller;
  }
  if ("limited" in caller)
    return route.rest === "info/refs"
      ? (await req.body?.cancel(), tooMany(caller.retryAfter, caller.message))
      : await limitedPost(req, deps, route.repo, service, caller);
  noteCaller(req, caller);
  // A push is always someone's: git asks for credentials before anything else.
  if (service === "receive-pack" && caller.kind === "anonymous") {
    await req.body?.cancel();
    return challenge();
  }

  const v2 = (req.headers.get("git-protocol") ?? "")
    .split(":")
    .includes("version=2");
  const purpose = service === "receive-pack" ? "push" : "fetch";
  /**
   * Make the call, at most MAX_REPO_CALLS times: on grant-pending, the same call again after
   * Retry-After (capped), with the seal it had; on grant-stale, once, with a fresh seal from auth.
   * So too, once, when repo refuses a cached seal itself (401 claims-invalid or claims-expired)
   * after auth's charge took it: a seal signed with a key a deploy has since dropped, say. Without
   * that, the seal stays in this isolate's cache and the credential fails here until it expires.
   */
  const withRetry = async <T>(
    call: (claim: string) => Promise<T | Refused>,
    isRefused: (v: T | Refused) => v is Refused,
    retryable: () => boolean,
  ): Promise<T | Refused> => {
    let reverified = false;
    /** The call; a cached seal's refusal comes back as a SealRefused, once, for a fresh seal. */
    const attempt = async (): Promise<T | Refused | SealRefused> => {
      try {
        return await call(await deps.claim(purpose, seal(caller), rid));
      } catch (e) {
        if (
          !reverified &&
          caller.kind === "credential" &&
          caller.cached &&
          isSealRefusal(e) &&
          retryable()
        )
          return new SealRefused(e);
        throw e;
      }
    };
    /** A fresh seal from auth in place of the one held, or auth's refusal of the credential. */
    const reverify = async (
      held: CredentialCaller,
    ): Promise<Refused | undefined> => {
      await deps.dropSeal(held.credential);
      const again = await deps.verify(held.credential, rid);
      if (!("seal" in again))
        return { refused: "auth", message: "credential refused" };
      await deps.cacheSeal(held.credential, again.seal, again.exp);
      held.seal = again.seal;
      held.cached = false;
      return undefined;
    };
    let answer = await attempt();
    for (let calls = 1; calls < MAX_REPO_CALLS; calls++) {
      if (answer instanceof SealRefused) {
        if (caller.kind !== "credential") throw answer.error;
        reverified = true;
        const refused = await reverify(caller);
        if (refused !== undefined) return refused;
      } else if (
        !isRefused(answer) ||
        caller.kind !== "credential" ||
        !retryable()
      )
        return answer;
      else if (answer.refused === "grant-pending") {
        await deps.wait(
          Math.min(
            answer.retryAfter ?? MAX_PENDING_WAIT_S,
            MAX_PENDING_WAIT_S,
          ) * 1000,
        );
      } else if (
        answer.refused === "grant-stale" &&
        !reverified &&
        // A job's seal is its own credential: nothing at auth to verify again.
        !isSeal(caller.credential)
      ) {
        reverified = true;
        const refused = await reverify(caller);
        if (refused !== undefined) return refused;
      } else return answer;
      answer = await attempt();
    }
    if (answer instanceof SealRefused) throw answer.error;
    return answer;
  };

  if (route.rest === "info/refs") {
    const r = await withRetry(
      (claim) =>
        deps.packs.refs(
          { RepoService: deps.repo, claim },
          refsForInfo(route.repo, service, v2),
        ),
      isRefusedResult,
      () => true,
    );
    if (isRefusedResult(r)) return refusedResponse(r, caller);
    return new Response(infoRefsBody(service, v2, r), {
      headers: {
        "content-type": `application/x-git-${service}-advertisement`,
        ...NO_CACHE,
      },
    });
  }

  if (service === "upload-pack") {
    let body: Uint8Array;
    try {
      body = await readBounded(requestBody(req), MAX_UPLOAD_REQUEST);
      const call = readUpload(route.repo, body, v2);
      if (call.kind === "ls-refs") {
        const r = await withRetry(
          (claim) =>
            deps.packs.refs(
              { RepoService: deps.repo, claim },
              refsForLsRefs(route.repo, call.args),
            ),
          isRefusedResult,
          () => true,
        );
        if (isRefusedResult(r)) return refusedResponse(r, caller);
        return result(service, lsRefsBody(call.args, r));
      }
      return await fetchPack(
        deps,
        call.head,
        body,
        call,
        v2,
        withRetry,
        caller,
      );
    } catch (e) {
      if (e instanceof WireError) return text(400, `bad request: ${e.message}`);
      throw e;
    }
  }

  // receive-pack. A push over the request cap is known to be once its command list is read when it
  // declares its length, else when the count passes the cap, whatever hop reads it then. It's
  // refused after the rest of its body is read (pushTooLarge, at most MAX_DRAIN), so git hears why.
  // Nothing past the command list of a declared one goes on to repo.
  const length = Number(req.headers.get("content-length") ?? 0);
  const counted = countedBody(req, deps.slices);
  let push;
  try {
    push = await readReceive(
      route.repo,
      new Framed(counted.body),
      Number.isSafeInteger(length) && length > 0 ? length : null,
    );
  } catch (e) {
    if (counted.over()) return await pushTooLarge(counted, null);
    if (e instanceof ListTooLong && e.capabilities.includes("report-status"))
      return result(
        "receive-pack",
        reportStatus({
          unpack_error: e.message,
          results: [],
          sideband: sidebandMax(false, e.capabilities),
        }),
      );
    if (e instanceof WireError) return text(400, `bad request: ${e.message}`);
    throw e;
  }
  if (length > MAX_PUSH_BODY) return await pushTooLarge(counted, push);
  const replay = new Replay(push.pack, MAX_REPLAY);
  let answer;
  try {
    answer = await withRetry(
      async (claim) =>
        first(
          await deps.packs.receive(
            { RepoService: deps.repo, claim },
            push.head,
            replay.stream(),
          ),
          isReceiveLine,
          deps.slices,
        ),
      isRefusedLine,
      () => replay.replayable(),
    );
  } catch (e) {
    if (counted.over()) return await pushTooLarge(counted, push);
    const failed = failedResponse(e);
    if (failed.status === 401) throw e;
    console.error(`git: a push failed (${rid}):`, e);
    return await toldInReport(failed, counted, push);
  }
  // An answer that came before the pack was read (over the plan's storage, a refused session) waits
  // for the rest of it: git reads nothing until it has sent the whole request, so a reply sent
  // meanwhile closes the connection on it, and it prints "the remote end hung up", not the reason.
  // Discovery can't say it sooner: it isn't told what will be pushed, and a deletion is allowed.
  if (
    isRefusedLine(answer) ||
    (answer.line !== null && "report" in answer.line)
  )
    await replay.drain();
  if (counted.over()) return await pushTooLarge(counted, push);
  if (isRefusedLine(answer)) {
    const refused = refusedResponse(answer, caller);
    return refused.status === 401
      ? refused
      : await toldInReport(refused, counted, push);
  }
  return result(
    service,
    renderReceive(answer.rest, {
      max: push.max,
      quiet: push.quiet,
      shallow: push.shallow,
      site:
        new URL(req.url).origin +
        "/" +
        encodeURIComponent(route.repo.owner) +
        "/" +
        encodeURIComponent(route.repo.name),
    }),
  );
}

/** The seal a caller's claims act on, or null for a signed-out one. */
function seal(caller: Caller): string | null {
  return caller.kind === "credential" ? caller.seal : null;
}

/**
 * Who's asking. No credential: a signed-out caller, charged to its IP. A credential with a seal
 * cached: that seal. Otherwise the credential hasn't verified, so it's charged to the IP before
 * auth is asked (a random password per request earns no bucket of its own), and a refused one is
 * challenged.
 */
async function identify(
  req: Request,
  deps: GitDeps,
  rid: string,
  start: boolean,
): Promise<Caller | Limited | Response> {
  const credential = basicCredential(req);
  if (credential === MALFORMED) return challenge();
  const ip = req.headers.get("cf-connecting-ip");
  // Anonymous git has buckets of its own per address, apart from the API's and page views', so a
  // clone, a CI box's fetches and an ls-remote loop never meet the API's 60 a minute. Two of them,
  // so the refusal comes where git prints it: a GET info/refs begins a conversation
  // (GitStartLimiter, 300 in 10 s), and git prints a refused GET's body; the POSTs that follow
  // (GitLimiter, 900 in 10 s, three a conversation) are refused only for a client that skips the
  // GET, since git prints nothing of a refused POST but its status. Past either: 429 with
  // Retry-After, which git's http.maxRetries honors. A challenge here would read to a signed-out
  // caller as a private repository and ask for a password it doesn't need. git reads a public
  // repository anonymously unless its credential is sent up front (docs/start/agent.md), so those
  // reads share the address's buckets; a push's anonymous probe never reaches here (serveGit).
  if (credential === null)
    return (await deps.admitAnonymous(ip, start))
      ? { kind: "anonymous" }
      : limited(
          GIT_PERIOD_S,
          start
            ? "This host begins at most " +
                String(GIT_STARTS) +
                " anonymous git clones, fetches or ls-remotes in " +
                String(GIT_PERIOD_S) +
                " s from one address. Try again in " +
                String(GIT_PERIOD_S) +
                " s, or sign in."
            : "This host serves at most " +
                String(GIT_LIMIT) +
                " anonymous git requests in " +
                String(GIT_PERIOD_S) +
                " s from one address.",
        );
  // A CI job's token is a seal repo signed (mint.ts mintJobClaims), not a raw token auth reads: it
  // goes to repo as what git acts on, and repo verifies it whole and holds it to its live job
  // (can.ts). So does a CI dispatch's (the runner's checkout of its commit), which repo holds to a
  // read of its own repository while the dispatch is in flight. Any other seal from outside is
  // refused, as main refuses one (refuseOutsideSeal): only these are handed to clients.
  if (isSeal(credential))
    return !SEALS_HANDED_OUT.has(unverifiedKind(credential) ?? "")
      ? challenge()
      : (await deps.admitCredential(credential))
        ? { kind: "credential", credential, seal: credential, cached: false }
        : limited(CREDENTIAL_PERIOD_S, CREDENTIAL_SPENT);
  const cached = await deps.cachedSeal(credential);
  if (cached !== undefined) {
    if (!(await deps.admitCredential(credential)))
      return limited(CREDENTIAL_PERIOD_S, CREDENTIAL_SPENT);
    const charged = await deps.chargeSeal(credential, cached, rid);
    if ("charged" in charged)
      return { kind: "credential", credential, seal: cached, cached: true };
    if (charged.refused === "rate")
      return limited(charged.retryAfter, ACCOUNT_SPENT);
    await deps.dropSeal(credential);
    // The credential no longer stands: it's refused as a wrong one is. A challenge has git forget
    // the password it holds, so one that may still stand never gets it: an agent whose grant changed
    // since its seal was cached goes on with a fresh seal, if auth gives one. It verified within the
    // minute, so its address isn't charged again.
    if (charged.refused === "credential") return challenge();
  } else if (!(await deps.admitVerify(ip)))
    return limited(
      VERIFY_PERIOD_S,
      "Too many new credentials were checked from this address in the last minute.",
    );
  const v = await deps.verify(credential, rid);
  if ("seal" in v) {
    await deps.cacheSeal(credential, v.seal, v.exp);
    return { kind: "credential", credential, seal: v.seal, cached: false };
  }
  if (v.refused === "rate") return limited(v.retryAfter, ACCOUNT_SPENT);
  return v.refused === "ended" ? challenge(v.message) : challenge();
}

/**
 * A caller a rate limit refused: how long until it may try again, and which limit, in words git
 * prints. Where it's said depends on where in git's conversation the request falls (serveGit).
 */
interface Limited {
  readonly limited: true;
  readonly retryAfter: number;
  readonly message: string;
}

function limited(retryAfter: number, message: string): Limited {
  return { limited: true, retryAfter, message };
}

const CREDENTIAL_SPENT =
  "This credential has made too many git requests in the last " +
  String(CREDENTIAL_PERIOD_S) +
  " s.";
const ACCOUNT_SPENT = "This account's rate limit (or its owner's) is spent.";

/**
 * A POST a rate limit refused, in git's own words. Its conversation's GET was let through, and git
 * prints nothing of a refused POST but its status: a fetch would die on "expected flush after ref
 * listing", a push on "the remote end hung up". So a fetch gets an ERR line, which git prints as
 * "remote error:" and stops, and a push gets its report-status, once git has sent the whole request,
 * since it reads nothing before. Without report-status there's no way to say it: a 429. Either way
 * git doesn't retry on its own, so the words say when to.
 */
async function limitedPost(
  req: Request,
  deps: GitDeps,
  repo: RepoName,
  service: Service,
  l: Limited,
): Promise<Response> {
  const line = `${l.message} Try again in ${String(l.retryAfter)} s.`;
  const headers = { "retry-after": String(l.retryAfter) };
  if (service === "upload-pack") {
    await req.body?.cancel();
    return result(service, pkt(`ERR ${line}\n`), headers);
  }
  const counted = countedBody(req, deps.slices);
  let push: ReceiveCall | null = null;
  try {
    push = await readReceive(repo, new Framed(counted.body), null);
  } catch {
    // An unreadable command list can't carry the refusal: the 429 below.
  }
  await counted.drain();
  if (push === null || !push.reports) return tooMany(l.retryAfter, line);
  return result(
    "receive-pack",
    reportStatus({
      unpack_error: line,
      results: push.head.commands.map((c) => ({
        ref: c.ref,
        error: "rate limited",
      })),
      sideband: push.max,
    }),
    headers,
  );
}

function tooMany(
  retryAfter: number,
  message = "rate limit exceeded",
): Response {
  return new Response(message + "\n", {
    status: 429,
    headers: { "retry-after": String(retryAfter), ...NO_CACHE },
  });
}

function result(
  service: Service,
  body: BodyInit,
  extra: Record<string, string> = {},
): Response {
  return new Response(body, {
    headers: {
      "content-type": `application/x-git-${service}-result`,
      ...NO_CACHE,
      ...extra,
    },
  });
}

/** A fetch: /git/fetch with the head and the client's own bytes; its first line decides the status. */
async function fetchPack(
  deps: GitDeps,
  head: FetchHead,
  body: Uint8Array,
  call: { max: number; done: boolean; caps: string[] },
  v2: boolean,
  withRetry: <T>(
    c: (claim: string) => Promise<T | Refused>,
    r: (v: T | Refused) => v is Refused,
    retryable: () => boolean,
  ) => Promise<T | Refused>,
  caller: Caller,
): Promise<Response> {
  const answer = await withRetry(
    async (claim) =>
      first(
        await deps.packs.fetch(
          { RepoService: deps.repo, claim },
          head,
          streamOf(body),
        ),
        isFetchLine,
        deps.slices,
      ),
    isRefusedLine,
    () => true,
  );
  if (isRefusedLine(answer)) return refusedResponse(answer, caller);
  const served = result(
    "upload-pack",
    renderFetch(answer.rest, {
      v2,
      caps: call.caps,
      done: call.done,
      max: call.max,
    }),
  );
  const path = fetchPath(answer.line);
  if (path !== undefined) served.headers.set(PATH_HEADER, path);
  return served;
}

/** Says which way a fetch was served, for whoever reads GIT_TRACE_CURL or a log. */
const PATH_HEADER = "x-githost-path";

/** `stream`: stored packs, as they are. `engine`: the engine built the answer. */
function fetchPath(line: FetchLine | null): "stream" | "engine" | undefined {
  if (line === null) return undefined;
  if ("stream" in line) return "stream";
  return "engine" in line || "progress" in line ? "engine" : undefined;
}

/** An answer's first line, read: a refusal, or the stream with that line put back. */
async function first<L>(
  stream: ReadableStream<Uint8Array>,
  is: (v: unknown) => v is L,
  slices: Slicer,
): Promise<Refused | { line: L | null; rest: Framed }> {
  const framed = new Framed(stream, slices);
  const line = await framed.peekLine(is);
  if (
    line !== null &&
    isRecord(line) &&
    "refused" in line &&
    isRefusedValue(line)
  ) {
    await framed.cancel("refused");
    return line;
  }
  return { line, rest: framed };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isRefusedValue(
  v: Record<string, unknown>,
): v is Record<string, unknown> & Refused {
  return (
    (v.refused === "auth" ||
      v.refused === "not-found" ||
      v.refused === "forbidden" ||
      v.refused === "grant-stale" ||
      v.refused === "grant-pending") &&
    typeof v.message === "string" &&
    (v.retryAfter === undefined || typeof v.retryAfter === "number")
  );
}

function isRefusedResult(v: RefsResult | Refused): v is Refused {
  return "refused" in v;
}

function isRefusedLine(v: Refused | { rest: Framed }): v is Refused {
  return "refused" in v;
}

/**
 * The most one HTTP request may carry (Cloudflare's edge on Free and Pro zones is 100 MiB): a push
 * past it is refused with PUSH_TOO_LARGE, everywhere, so local serve refuses what production does.
 */
export const MAX_PUSH_BODY = 100_000_000;

/** Why a push was refused for its size, as git prints it ("remote unpack failed: …"). */
export const PUSH_TOO_LARGE = `this host takes at most ${String(MAX_PUSH_BODY / 1e6)} MB in one push, and nothing was stored. Bring a history this large as an import`;

/** What git prints beside each ref of a push refused for its size. */
export const PUSH_TOO_LARGE_REF = `push over ${String(MAX_PUSH_BODY / 1e6)} MB`;

/**
 * A push refused for its size, answered in report-status so git prints why: each ref rejected with
 * the cap, after the rest of the body is read, since git reads nothing until it has sent it all and
 * prints only "the remote end hung up" if it's cut off. That read stops at MAX_DRAIN, wherever the
 * host runs: past it the client is cut off, and git prints only that it hung up. Without a command list to name (or report-status to say it in), a plain 413.
 */
async function pushTooLarge(
  counted: Counted,
  push: ReceiveCall | null,
): Promise<Response> {
  await counted.drain();
  if (push === null || !push.reports)
    return new Response(`push refused: ${PUSH_TOO_LARGE}.\n`, {
      status: 413,
      headers: { "content-type": "text/plain", ...NO_CACHE },
    });
  return result(
    "receive-pack",
    reportStatus({
      unpack_error: PUSH_TOO_LARGE,
      results: push.head.commands.map((c) => ({
        ref: c.ref,
        error: PUSH_TOO_LARGE_REF,
      })),
      sideband: push.max,
    }),
  );
}

/**
 * The most of a push read to tell its pusher, in the report, why it was refused for something other
 * than its size (a limit, a refusal, a failure): past it, git gets the bare status. Bounded well
 * below MAX_DRAIN, so a refused caller can't keep the Worker reading.
 */
const MAX_REFUSAL_DRAIN = 16 * 1024 * 1024;

/**
 * A push refused before its request was read (`res`: the limit's 429, say): its command list read,
 * so the refusal can be told in its report (toldInReport). A request that doesn't read as a push
 * gets `res` as it was.
 */
async function refusedPushBefore(
  req: Request,
  slices: Slicer,
  repo: RepoName,
  res: Response,
): Promise<Response> {
  const counted = countedBody(req, slices);
  let push: ReceiveCall;
  try {
    push = await readReceive(repo, new Framed(counted.body));
  } catch {
    await counted.drain(0);
    return res;
  }
  return await toldInReport(res, counted, push);
}

/**
 * A push refused or failed once git has sent it: git reads nothing of a POST's answer but its
 * status, so it prints "RPC failed; HTTP 429" and "the remote end hung up", never why. When git
 * asked for report-status, the reason goes there instead: once the request is read whole (at most
 * MAX_REFUSAL_DRAIN; past that, `res` as it was), unpack fails with it and each ref is refused with
 * it, so git prints it. After a failure (a 5xx other than 503), whether the push landed isn't known
 * here: git is told to fetch and see.
 */
async function toldInReport(
  res: Response,
  counted: Counted,
  push: ReceiveCall | null,
): Promise<Response> {
  const said = (await res.text()).trim().replace(/\s+/g, " ");
  const whole =
    push !== null && push.reports && (await counted.drain(MAX_REFUSAL_DRAIN));
  if (push === null || !whole)
    return new Response(said === "" ? null : said + "\n", {
      status: res.status,
      headers: res.headers,
    });
  const why = said === "" ? "HTTP " + String(res.status) : said;
  const after = res.headers.get("retry-after");
  const message =
    res.status >= 500 && res.status !== 503
      ? `githost couldn't finish the push (${why}); fetch to see whether it arrived, then push again`
      : after === null
        ? `githost: ${why}`
        : `githost: ${why}; push again in ${after} s`;
  return result(
    "receive-pack",
    reportStatus({
      unpack_error: message,
      results: push.head.commands.map((c) => ({ ref: c.ref, error: message })),
      sideband: push.max,
    }),
  );
}

/** A request's body, counted as it's read. */
interface Counted {
  body: ReadableStream<Uint8Array>;
  /** The count passed MAX_PUSH_BODY. */
  over: () => boolean;
  /**
   * Read what's left of the request and drop it, up to `limit` (MAX_DRAIN) in all, then cancel it.
   * → whether the request was read to its end.
   */
  drain: (limit?: number) => Promise<boolean>;
}

/**
 * The most of a request read to refuse it for its size: twice the cap. Below the edge (development,
 * a self-hosted Worker, a zone whose cap is higher), a push could otherwise keep the Worker reading.
 */
export const MAX_DRAIN = 2 * MAX_PUSH_BODY;

/**
 * The request's body as sent (before any gunzip), counted: past MAX_PUSH_BODY it errors, and
 * `over()` says so. It passes each slice on as it fills: nothing more is held. An error doesn't
 * cancel the request, so `drain` can still read the rest of it.
 */
function countedBody(req: Request, slices: Slicer): Counted {
  let n = 0;
  let over = false;
  const raw =
    req.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  const reader = slices(raw).getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        const r = await reader.read();
        if (r.done) return c.close();
        n += r.value.byteLength;
        if (n > MAX_PUSH_BODY) {
          over = true;
          c.error(new Error(`push body over ${String(MAX_PUSH_BODY)} bytes`));
          return;
        }
        c.enqueue(r.value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return {
    body: decoded(req, body),
    over: () => over,
    drain: async (limit = MAX_DRAIN) => {
      try {
        while (n <= limit) {
          const r = await reader.read();
          if (r.done) return true;
          n += r.value.byteLength;
        }
        await reader.cancel("push over the cap");
        return false;
      } catch {
        // A client that goes away mid-body has nothing left to hear.
        return false;
      }
    },
  };
}

/** `body`, gunzipped when git compressed it. */
function decoded(
  req: Request,
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const enc = req.headers.get("content-encoding");
  return enc === "gzip" || enc === "x-gzip"
    ? body.pipeThrough(new DecompressionStream("gzip"))
    : body;
}

/** The request's body, gunzipped when git compressed it. */
function requestBody(req: Request): ReadableStream<Uint8Array> {
  return decoded(
    req,
    req.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
  );
}

async function readBounded(
  s: ReadableStream<Uint8Array>,
  max: number,
): Promise<Uint8Array> {
  const reader = s.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel("too large");
      throw new WireError(`request over ${max} bytes`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function streamOf(b: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(b);
      c.close();
    },
  });
}

/**
 * How much of a pack git keeps to send again after a grant-stale (git-port.md): two of the
 * Worker's 1 MiB slices (sliced.ts), since repo may read a slice ahead of what it answers.
 */
export const MAX_REPLAY = 2 * 1024 * 1024;

/**
 * A pack streamed to repo, with what was sent kept up to `max` bytes, so a refusal before repo read
 * past that can be answered by sending it again. Past `max` it's no longer replayable.
 */
class Replay {
  private sent: Uint8Array[] = [];
  private size = 0;
  private over = false;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null;

  constructor(
    pack: ReadableStream<Uint8Array> | null,
    private readonly max: number,
  ) {
    this.reader = pack?.getReader() ?? null;
  }

  replayable(): boolean {
    return !this.over;
  }

  /** Read the rest and keep none of it. Only once repo has answered: it must not be reading too. */
  async drain(): Promise<void> {
    try {
      while (this.reader !== null && !(await this.reader.read()).done);
    } catch {
      // The client went away, or sent more than a push may (countedBody's `over` says so).
    }
  }

  /** The pack from its start: what was kept, then the rest as it comes; null for no pack. */
  stream(): ReadableStream<Uint8Array> | null {
    const reader = this.reader;
    if (reader === null) return null;
    const kept = [...this.sent];
    return new ReadableStream<Uint8Array>(
      {
        pull: async (c) => {
          const next = kept.shift();
          if (next !== undefined) return c.enqueue(next);
          const { done, value } = await reader.read();
          if (done) return c.close();
          if (!this.over) {
            this.size += value.length;
            if (this.size > this.max) {
              this.over = true;
              this.sent = [];
            } else this.sent.push(value);
          }
          c.enqueue(value);
        },
      },
      { highWaterMark: 1 },
    );
  }
}
