import type {
  ExportedHandler,
  Message,
  MessageBatch,
} from "@cloudflare/workers-types";
import { BINDINGS } from "./bindings";
import { DEAD_BATCH, deadConsumer } from "./events/dead";
import { answerStranger } from "./auth/strangers";
import { CLIENT_IP_HEADER, clientKey, withinAnonLimit } from "./auth/client";
import { type Env, json, publicOrigin, repoStub, accountStub } from "./env";
import { isJsonObject, type JsonObject, parseJson } from "./json";
import { prewarm } from "./prewarm";
import {
  ACCEPTANCE_ORG,
  invalidLogin,
  parseRepo,
  type RepoName,
  repoName,
  repoRef,
  validAcceptanceLogin,
  validRepoName,
} from "./accounts/names";
import { createAccount, createRepo } from "./accounts/create";
import { SYSTEM } from "./repo";
import { credential } from "./auth/credentials";
import { refuseOutsideSeal } from "./auth/claims-auth";
import { HttpError } from "./util/http-error";
import { api } from "./api";
import {
  advertiseAlso,
  infoRefs,
  receivePack,
  uploadPack,
  wantsV2,
} from "./git";
import { devClock, devR2 } from "./devclock";
import { internal } from "./internal";
import { setupRoute } from "./setup/migrate";
import { isSignInFlow, signInFlow } from "./signin/flow";
import { ghError, v3 } from "./api/v3";
import { isNamed, statusOf } from "./crossed";
import { graphqlHttp } from "./api/graphql";
import {
  authorize,
  chargeAnonymousGit,
  chargeDeferred,
} from "./auth/authorize";
import { browserDownload } from "./releases/routes";
import { MAX_REQUEST_BODY } from "./limits";
import { budgeted, newBudget, runWith } from "./budget";
import { consume, MAX_BATCH as SEARCH_BATCH } from "./search/consumer";
import { billingRoutes } from "./billing/billing-service";
import { bestEffort, withCtx } from "./search/seam";
import { imageProxy, PROXY_PREFIX } from "./imageproxy";

import { WorkerEntrypoint } from "cloudflare:workers";
import {
  asUi,
  coreMeter,
  currentMeter,
  GitLimited,
  metered,
  PAGE_VIEW,
  PAGE_VIEW_HEADER,
  RateLimited,
  rateHeaders,
} from "./auth/meter";
export { Repo } from "./repo";
export { Account } from "./accounts/account";
export { Inbox } from "./events/inbox";
export { RunnerQueue } from "./runners/runner-queue";
import { isRunnerApi, runnerApi } from "./runners/runner-api";
import {
  isWakeMessage,
  WAKE_BATCH,
  wakeConsumer,
} from "./runners/wake-consumer";
export { Tenant } from "./tenant";
import {
  isDeliverBody,
  NOTIFY_BATCH,
  NOTIFY_DELIVER_BATCH,
  notifyConsumer,
  notifyDeliverConsumer,
} from "./events/notify";
import {
  deliveryConsumer,
  HOOK_DELIVERY_BATCH,
  HOOK_EVENTS,
  hooksConsumer,
} from "./hooks/deliver";
import { isDeliveryMessage } from "./hooks/store";
import {
  INDEX_BATCH,
  indexConsumer,
  Q,
  ROUTER_BATCH,
  router,
} from "./events/queue";
import { ciConsumer } from "./ci/consumer";
import { MAX_REPOS } from "./ci/trigger";
import { collabConsumer } from "./pulls/consumer";
import { pushedConsumer } from "./pushhooks/consumer";
import type { QueueBody } from "./events/emit";
import { BOOKMARK_HEADER, bookmark, withReads, writes } from "./d1";
import { sweepDirectory } from "./directory/sweep";
import { mcp } from "./mcp/mcp";
import { isOAuthPath, oauth } from "./oauth/oauth";
import {
  ENGINE_RETRY_AFTER_S,
  engineHealth,
  engineNotUp,
  objectBusy,
  objectBusyResponse,
} from "./engine-up";
export { Engine, EngineEgress } from "./container";
export { Runner, RunnerEgress } from "./ci/runner";

/** The request's body as a JSON object; undefined when it isn't one. */
async function readJson(req: Request): Promise<JsonObject | undefined> {
  try {
    const v = parseJson(await req.text());
    return isJsonObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const isNameList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * The acceptance interface (charter), unchanged on the outside: agents are Bots owned by the
 * built-in org `acceptance`, repositories are `acceptance/<name>` with writers=write and
 * readers=read, and the log is the Repo DO's.
 */
function isAdminRequest(req: Request, env: Env): boolean {
  const c = credential(req, env);
  return c !== undefined && c !== "invalid" && c.kind === "admin";
}

const ACCEPTANCE_LOG = /^\/acceptance\/repos\/([^/]+)\/log$/;

/** POST /acceptance/agents, POST /acceptance/repos, GET /acceptance/repos/<name>/log. */
export const isAcceptanceApi = (method: string, path: string): boolean =>
  (method === "POST" &&
    (path === "/acceptance/agents" || path === "/acceptance/repos")) ||
  (method === "GET" && ACCEPTANCE_LOG.test(path));

async function acceptance(req: Request, env: Env, url: URL): Promise<Response> {
  // An instance that didn't ask for the acceptance interface doesn't have it (`pnpm selfhost`
  // sets ACCEPTANCE_TOKEN only with --acceptance): no door to knock on, not a locked one.
  if ((env.ACCEPTANCE_TOKEN ?? "") === "")
    return json({ error: "not found" }, 404);
  if (!isAdminRequest(req, env)) return json({ error: "unauthorized" }, 401);
  const path = url.pathname;
  if (req.method === "POST" && path === "/acceptance/agents") {
    const body = await readJson(req);
    const name = body?.name;
    if (typeof name !== "string" || !validAcceptanceLogin(name))
      return json({ error: invalidLogin("invalid name", name) }, 400);
    const id = await createAccount(env, {
      login: name,
      type: "Bot",
      owner: ACCEPTANCE_ORG,
    });
    if (id === undefined) return json({ error: "agent exists" }, 409);
    const t = await accountStub(env, { id, login: name }).createToken({
      name: "acceptance",
      full: true,
    });
    return json({ name, token: t!.token }, 201);
  }
  if (req.method === "POST" && path === "/acceptance/repos") {
    const body = await readJson(req);
    const name = body?.name;
    const writers = body?.writers ?? [];
    const readers = body?.readers ?? [];
    if (typeof name !== "string" || !validRepoName(name))
      return json({ error: "invalid name" }, 400);
    if (!isNameList(writers) || !isNameList(readers))
      return json({ error: "writers and readers must be lists of names" }, 400);
    // A name in both lists is a writer.
    const w = new Set(writers.map((x) => x.toLowerCase()));
    const grants = [
      ...readers
        .filter((r) => !w.has(r.toLowerCase()))
        .map((login) => ({
          login,
          role: "read" as const,
          refs: null,
          paths: null,
        })),
      ...writers.map((login) => ({
        login,
        role: "write" as const,
        refs: null,
        paths: null,
      })),
    ];
    const r = await createRepo(env, ACCEPTANCE_ORG, name, {
      grants,
      by: SYSTEM, // the acceptance administrator (isAdminRequest), not a person
    });
    if (r === "exists") return json({ error: "repo exists" }, 409);
    if (r === "no owner") return json({ error: "no acceptance org" }, 500);
    if (typeof r === "object" && "refused" in r)
      return json({ error: r.refused.message }, 403);
    return json({ url: `${publicOrigin(env, url)}/${name}.git` }, 201);
  }
  const m = ACCEPTANCE_LOG.exec(path);
  if (req.method === "GET" && m !== null) {
    const [, name] = m;
    const r =
      name === undefined ? undefined : parseRepo(decodeURIComponent(name));
    const log =
      r !== undefined ? await repoStub(env, r.full).logIfExists() : null;
    return log !== null ? json(log) : json({ error: "not found" }, 404);
  }
  return json({ error: "not found" }, 404);
}

const challenge = () =>
  new Response("authentication required\n", {
    status: 401,
    headers: { "www-authenticate": 'Basic realm="githost", charset="UTF-8"' },
  });

async function git(
  req: Request,
  env: Env,
  url: URL,
  repo: RepoName,
  rest: string,
): Promise<Response> {
  let service: string | null = null;
  if (rest === "info/refs" && req.method === "GET") {
    service = url.searchParams.get("service");
    if (service !== "git-upload-pack" && service !== "git-receive-pack")
      return new Response("only the smart HTTP protocol is supported\n", {
        status: 403,
      });
  } else if (
    (rest === "git-upload-pack" || rest === "git-receive-pack") &&
    req.method === "POST"
  ) {
    service = rest;
  } else {
    return new Response("not found\n", { status: 404 });
  }
  const write = service === "git-receive-pack";
  // The Repo DO call that authorizes also answers what comes next: info/refs' advertisement,
  // receive-pack's pushStart() (one round trip, not two).
  const also =
    rest === "info/refs"
      ? advertiseAlso(service, wantsV2(req))
      : write
        ? { push: true }
        : undefined;
  // Signed out: charged before the repository's object is asked anything (chargeAnonymousGit).
  const charged = await chargeAnonymousGit(env, req, rest === "info/refs");
  const auth = await authorize(env, req, repo, {
    action: write ? "contents:write" : "contents:read",
    ...(also !== undefined ? { also } : {}),
  });
  const refuse = (res: Response) => (
    void auth.also?.advertisement?.cancel().catch(() => {}),
    res
  );
  // Git sends credentials only when challenged: anonymous callers get a challenge for
  // anything but reading a public repository.
  if (auth.badCredentials) return refuse(challenge());
  const d = auth.can(write ? "contents:write" : "contents:read");
  if (!d.ok) {
    if (d.status === 401) return refuse(challenge());
    // A reader's push keeps "forbidden: read-only access" in front of the plain words: git clients
    // and scripts have matched that text since the first release.
    const msg =
      d.status === 404
        ? "repository not found"
        : d.readOnly
          ? `forbidden: read-only access: ${d.reason}`
          : d.reason.startsWith("forbidden")
            ? d.reason
            : `forbidden: ${d.reason}`;
    return refuse(
      new Response(`${msg}${d.hint !== undefined ? ` (${d.hint})` : ""}\n`, {
        status: d.status,
      }),
    );
  }

  // Served: a caller with no credential is charged to its IP now (index.ts limited(), H4 2).
  await chargeDeferred(env, rest === "info/refs", charged).catch((e) => {
    refuse(new Response());
    throw e;
  });
  const ref = repoRef(
    repoName(auth.policy!.owner, auth.policy!.name),
    auth.policy!.id,
  );
  if (rest === "info/refs") {
    const res = await infoRefs(
      env,
      ref,
      service,
      wantsV2(req),
      publicOrigin(env, url),
      auth.also?.advertisement,
    );
    // A push is coming: start the engine while git builds its pack (prewarm.ts). Not for a push
    // the owner's plan refused at discovery: that would start a container for nothing, again on
    // every retry. Its DO calls take milliseconds; git's pack takes far longer.
    if (write && res.ok) prewarm(env, ref.key, auth.subject);
    return res;
  }
  if (write) return receivePack(env, ref, req, auth, publicOrigin(env, url));
  return uploadPack(env, ref, req);
}

/** `/<name>.git/…` (acceptance/<name>) or `/<owner>/<name>.git/…`; `.git` optional. */
const GIT_PATH =
  /^\/([^/]+?)(?:\/([^/]+?))?(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

/**
 * Run a legacy /api/* or git request under a core meter (auth/meter.ts coreMeter): the credential
 * check it makes anyway charges it (no call of its own), its answer carries GitHub's
 * X-RateLimit-* headers, and a refusal is GitHub's 403 or 429 with Retry-After, as JSON for the
 * API or plain text for git (which prints it).
 */
function limited(
  write: boolean,
  text: boolean,
  fn: () => Promise<Response>,
): Promise<Response> {
  // Inside a meter already (the UI's page view, index.ts UiApi): that one charges this request.
  if (currentMeter() !== undefined) return fn();
  return metered(coreMeter(write), async (m) => {
    m.deferAnon = text;
    let res: Response;
    try {
      res = await fn();
    } catch (e) {
      if (e instanceof GitLimited)
        return new Response(`${e.message}\n`, {
          status: 429,
          headers: {
            "retry-after": String(e.retryAfter),
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      if (!(e instanceof RateLimited)) throw e;
      const headers = {
        ...rateHeaders(m),
        "content-type": text
          ? "text/plain; charset=utf-8"
          : "application/json; charset=utf-8",
      };
      return new Response(
        text
          ? `${e.message}\n`
          : JSON.stringify({
              error: e.message,
              documentation_url: e.documentationUrl,
            }),
        { status: e.status, headers },
      );
    }
    const rh = rateHeaders(m);
    if (Object.keys(rh).length === 0) return res;
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(rh)) h.set(k, v);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: h,
    });
  });
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (path === "/healthz") {
    // Not ready while the local engine isn't up: nothing that needs it would work (engine-up.ts).
    const engine = await engineHealth(env, fetch);
    if (engine !== null)
      return new Response(`not ready ${env.RUN_ID ?? ""}: ${engine}\n`, {
        status: 503,
        headers: { "retry-after": String(ENGINE_RETRY_AFTER_S) },
      });
    return new Response(`ok ${env.RUN_ID ?? ""}\n`);
  }
  // Release assets' browser_download_url (before /acceptance/: acceptance repos' owner is `acceptance`).
  if (path.includes("/releases/download/")) {
    const dl = await browserDownload(req, env, url);
    if (dl !== null) return dl;
  }
  // The acceptance interface's three endpoints only: every other /acceptance/… path is the
  // acceptance org's repositories (/acceptance/<name> pages, /acceptance/<name>.git), below.
  if (isAcceptanceApi(req.method, path)) return acceptance(req, env, url);
  if (path === "/api/dev/clock")
    return devClock(req, env, isAdminRequest(req, env));
  if (path === "/api/dev/r2" && (req.method === "GET" || req.method === "PUT"))
    return devR2(req, url, env, isAdminRequest(req, env));
  // githost as the OAuth authorization server for /mcp (oauth/oauth.ts): metadata, authorize, token, connections.
  if (isOAuthPath(path)) return oauth(req, env, url);
  // githost's MCP server (mcp/mcp.ts): each tool is a route here, called in-process, inside one meter.
  if (path === "/mcp")
    return mcp(req, env, url, { route: (r) => route(r, env), limited });
  // Every /api/v3 path: GitHub's REST shapes, one router (api/v3.ts).
  if (path === "/api/v3" || path.startsWith("/api/v3/"))
    return v3(req, env, url);
  // GraphQL: the subset gh sends, bounded before it runs (api/graphql/).
  if (path === "/api/graphql") return graphqlHttp(req, env, url);
  // `pnpm selfhost`'s route (src/setup/migrate.ts), on its own public path: the command calls it
  // over the instance's hostname. It answers only to that run's SETUP_TOKEN (404 without one).
  if (path.startsWith("/-/setup/")) return setupRoute(req, env, url);
  // External images in rendered Markdown, through the signed image proxy (imageproxy.ts).
  if (path.startsWith(PROXY_PREFIX))
    return imageProxy(req, env, url, bestEffort);
  // Billing (billing/billing-service.ts): 404 unless Stripe is configured. Stripe's webhook calls are
  // signed, not authenticated, so they skip the meter (an anonymous caller's limit would refuse
  // Stripe's retries); an account's checkout and portal are metered as writes.
  if (path === "/api/billing/webhook") return billingRoutes(req, env, url);
  if (path.startsWith("/api/billing/"))
    return limited(req.method !== "GET" && req.method !== "HEAD", false, () =>
      billingRoutes(req, env, url),
    );
  // The runner protocol (runners/runner-api.ts): a registered runner's credential, 2 subrequests a
  // call. Not metered as an account's API: a runner long-polls for jobs as an agent does for
  // deliveries, and its credential names no account to charge.
  if (isRunnerApi(path)) return runnerApi(req, env, url);
  // Legacy /api/* is metered as /api/v3 is (H4 1): 1 per request, writes toward the secondary limit.
  if (path.startsWith("/api/"))
    return limited(req.method !== "GET" && req.method !== "HEAD", false, () =>
      api(req, env, url),
    );
  // The engine's and runner's door, on the public route only where they are native processes on
  // loopback (wrangler.jsonc, serve). With the EngineDomain Container binding (wrangler.production.jsonc)
  // it doesn't exist here at all: containers reach it through EngineEgress and RunnerEgress.
  // With the binding, /internal/ is no route at all: it answers 404 here rather than falling
  // through to the pages, which answered 200 for it (githost.ai's deploy check, 2026-12-15).
  if (path.startsWith("/internal/"))
    return env.EngineDomain === undefined
      ? internal(req, env, url)
      : new Response("not found\n", { status: 404 });
  // Signing in with GitHub, Google or OIDC: the redirects, callbacks and joining (signin/flow.ts).
  if (isSignInFlow(req.method, path, url.searchParams))
    return signInFlow(req, env, url);
  const [, owner, name, rest] = GIT_PATH.exec(path) ?? [];
  const repo =
    owner !== undefined && rest !== undefined
      ? parseRepo(name === undefined ? owner : `${owner}/${name}`)
      : undefined;
  // Git is charged as the API is (H4 2): anonymous callers per IP, accounts to their own core
  // limit. Pushes aren't writes toward the secondary limit: a push is how an agent works, and
  // 80 a minute would refuse ordinary bursts (the acceptance battery pushes 220 in a row).
  if (repo !== undefined && rest !== undefined)
    return limited(false, true, () => git(req, env, url, repo, rest));
  // Everything else is the web UI (apps/web), reached through a service binding.
  if (env.WebService !== undefined && !path.startsWith("/api/"))
    return withPagePolicy(await env.WebService.fetch(req));
  return new Response("not found\n", { status: 404 });
}

/**
 * The part of the site-wide Content-Security-Policy a `<meta>` can't carry, on every HTML page,
 * prerendered or not: no framing (frame-ancestors is ignored in a meta policy), no plugins, no
 * <base>, and images from the host only (outside ones come through /-/img/). Scripts and styles
 * are the page's own `<meta>` policy, with Astro's hashes (apps/web/astro.config.ts). Appended,
 * so a page's own policy (OAuth consent's form-action) stands beside it: each one must allow.
 */
const PAGE_POLICY =
  "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; img-src 'self' data: blob:";

function withPagePolicy(res: Response): Response {
  if (!(res.headers.get("content-type") ?? "").startsWith("text/html"))
    return res;
  const out = new Response(res.body, res);
  out.headers.append("content-security-policy", PAGE_POLICY);
  return out;
}

/** The search stream's consumer (src/search/consumer.ts) takes the router's `push` envelopes as they are (its `work` reads each body). */
const searchConsumer: Consumer = (batch, env) => consume(batch, env);

/** Each queue's consumer (src/events/queue.ts). */
type Consumer = (batch: MessageBatch<QueueBody>, env: Env) => Promise<void>;

/**
 * A consumer of a queue whose bodies aren't QueueBody: each body is checked (`is`) before the
 * consumer sees it. One of the wrong shape is retried on its own (on to the dead-letter queue),
 * and logged; the rest of the batch goes on, so it can't hold good messages back.
 */
function checked<M>(
  is: (b: unknown) => b is M,
  consumer: (batch: MessageBatch<M>, env: Env) => Promise<void>,
): Consumer {
  return async (batch, env) => {
    const all: readonly Message<unknown>[] = batch.messages;
    const good: Message<M>[] = [];
    for (const m of all) {
      if (isMessageOf(m, is)) good.push(m);
      else {
        console.error(
          `queue ${batch.queue}: message ${m.id} has a body of the wrong shape`,
        );
        m.retry();
      }
    }
    if (good.length === 0) return;
    return consumer(
      {
        messages: good,
        queue: batch.queue,
        metadata: batch.metadata,
        retryAll: (o) => {
          for (const m of good) m.retry(o);
        },
        ackAll: () => {
          for (const m of good) m.ack();
        },
      },
      env,
    );
  };
}
const isMessageOf = <M>(
  m: Message<unknown>,
  is: (b: unknown) => b is M,
): m is Message<M> => is(m.body);
/**
 * Each consumer's batch: the most messages one invocation takes whole inside its subrequest
 * ceiling, so none is retried for capacity. wrangler.jsonc and wrangler.production.jsonc set each
 * queue's max_batch_size to this (test/batches.test.ts).
 */
export const BATCHES: Record<string, number> = {
  [Q.events]: ROUTER_BATCH,
  [Q.index]: INDEX_BATCH,
  [Q.ci]: MAX_REPOS,
  [Q.collab]: 1,
  [Q.pushed]: 1,
  [Q.notify]: NOTIFY_BATCH,
  [Q.notifyDeliver]: NOTIFY_DELIVER_BATCH,
  [Q.hooks]: HOOK_EVENTS,
  [Q.hookDeliveries]: HOOK_DELIVERY_BATCH,
  [Q.search]: SEARCH_BATCH,
  [Q.dead]: DEAD_BATCH,
  [Q.wake]: WAKE_BATCH,
};
export const CONSUMERS: Record<string, Consumer> = {
  [Q.events]: router,
  [Q.index]: indexConsumer,
  [Q.ci]: ciConsumer,
  [Q.collab]: collabConsumer,
  [Q.pushed]: pushedConsumer,
  [Q.notify]: notifyConsumer,
  [Q.notifyDeliver]: checked(isDeliverBody, notifyDeliverConsumer),
  [Q.hooks]: hooksConsumer,
  [Q.hookDeliveries]: checked(isDeliveryMessage, deliveryConsumer),
  [Q.search]: searchConsumer,
  [Q.dead]: deadConsumer,
  [Q.wake]: checked(isWakeMessage, wakeConsumer),
};

/**
 * A queue's consumer, by its role: a self-hosted instance names its queues `<prefix>-<role>`
 * (scripts/selfhost/render.ts renamer; `githost` by default, another for a staging instance), and
 * wrangler adds `-preview` to a preview's. A queue left from the event shards githost had until
 * 2026-12 ends `-<i>`: consumed as its role's while it drains (scripts/selfhost/render.ts
 * drainShards). The longest role the name ends with wins, so `notify-deliver` is never taken for
 * another.
 */
export function consumerFor(queue: string): Consumer | undefined {
  const name = queue.replace(/-preview$/, "").replace(/-\d+$/, "");
  let best: { role: string; consumer: Consumer } | undefined;
  for (const [q, consumer] of Object.entries(CONSUMERS)) {
    const role = q.slice(q.indexOf("-"));
    if (
      name.endsWith(role) &&
      name.length > role.length &&
      (best === undefined || role.length > best.role.length)
    )
      best = { role, consumer };
  }
  return best?.consumer;
}

/** The job kinds in a queue batch, for the audit line: `type.action` per envelope, distinct, joined by `+`. */
function auditKinds(messages: readonly Message<unknown>[]): string {
  const kinds = new Set<string>();
  for (const m of messages) kinds.add(auditKind(m.body));
  return kinds.size > 0 ? [...kinds].sort().join("+") : "empty";
}

/** A message body's `type.action` (or `type`); "unknown" without a type. Bodies are anyone's JSON. */
function auditKind(b: unknown): string {
  if (typeof b !== "object" || b === null) return "unknown";
  const type = "type" in b && typeof b.type === "string" ? b.type : "";
  const action = "action" in b && typeof b.action === "string" ? b.action : "";
  if (type === "") return "unknown";
  return action !== "" ? `${type}.${action}` : type;
}

export { BINDINGS };

const handler = {
  // Every request gets its own subrequest budget; every binding it uses counts against it.
  async fetch(req, rawEnv, ctx): Promise<Response> {
    // A claims seal is minted inside, for a Domain; one presented from outside is refused before
    // anything reads the request (auth/claims-auth.ts). UiApi's page loads come through here too.
    try {
      refuseOutsideSeal(req);
    } catch (e) {
      if (e instanceof HttpError) return ghError(e.status, e.message);
      throw e;
    }
    const path = new URL(req.url).pathname;
    // The JSON API and the UI are bounded by construction (cross-repository views are one
    // D1 query), so they enforce in every mode; git and /internal follow SUBREQUEST_BUDGET.
    const bounded =
      !/^\/(internal|acceptance)\//.test(path) && !GIT_PATH.test(path);
    const budget = newBudget(bounded ? "enforce" : rawEnv.SUBREQUEST_BUDGET);
    budget.label = `${req.method} ${new URL(req.url).pathname}`;
    if (Number(req.headers.get("content-length") ?? 0) > MAX_REQUEST_BODY)
      return new Response(`request body exceeds ${MAX_REQUEST_BODY} bytes\n`, {
        status: 413,
      });
    const env = budgeted(rawEnv, budget, BINDINGS);
    let res: Response;
    let bm: string | null = null;
    let wrote = 0;
    try {
      // D1 reads go through this request's sessions (src/d1.ts); the response says how far they read.
      ({ res, bm } = await withReads(req, async () => {
        const r = await runWith(budget, () =>
          withCtx(ctx, () => route(req, env)),
        );
        wrote = writes();
        return { res: r, bm: bookmark() };
      }));
    } catch (e) {
      // By name: one thrown in a Durable Object arrives through its stub without its class.
      if (isNamed(e, "BodyTooLarge"))
        return new Response(`${e.message}\n`, { status: 502 });
      if (isNamed(e, "EngineNotUp")) return engineNotUp(e);
      // A Durable Object that couldn't keep up (overloaded, or a transient failure the runtime's
      // own retries didn't cover): 503 with Retry-After rather than the runtime's bare 500.
      if (objectBusy(e)) {
        console.error(
          `${req.method} ${new URL(req.url).pathname}: busy object: ${e.message}`,
        );
        return objectBusyResponse();
      }
      // A store's refusal is returned as a value; one a method forgot to catch still answers its own status.
      // The directory's schema is behind this code (a deploy whose migrations haven't run): the
      // write changed nothing, and it can be retried once they have (src/d1.ts).
      if (isNamed(e, "Refused") && e.message === "refused: upgrading")
        return new Response(
          "the directory is being upgraded; try again shortly\n",
          { status: 503, headers: { "retry-after": "30" } },
        );
      if (isNamed(e, "StoreError") || isNamed(e, "NotFound")) {
        const status = statusOf(e);
        if (status !== undefined) res = ghError(status, e.message);
        else throw e;
      } else {
        if (!isNamed(e, "SubrequestBudgetExceeded")) throw e;
        console.error(
          `${req.method} ${new URL(req.url).pathname}: ${e.message}: ${budget.log.join(", ")}`,
        );
        res = new Response(`${e.message}\n`, { status: 500 });
      }
    }
    // Subrequests made while a streamed body is read are counted (and enforced) but come
    // after this header.
    if (res.status === 101 || res.webSocket !== null) return res;
    // A stranger's JSON leaves out what's about people (auth/strangers.ts). No I/O.
    res = await answerStranger(req, env, res);
    const out = new Response(res.body, res);
    out.headers.set("x-githost-subrequests", String(budget.used));
    // Directory writes, when there were any: no read may make one (tests/api's audit).
    if (wrote > 0) out.headers.set("x-githost-directory-writes", String(wrote));
    if (bm !== null) out.headers.set(BOOKMARK_HEADER, bm);
    return out;
  },

  // Queue consumers run under the same counter as fetch, always enforced: their cost is fixed
  // by construction (bounded batches), so a design that would grow fails here first.
  async queue(batch, rawEnv): Promise<void> {
    const handler = consumerFor(batch.queue);
    if (handler === undefined) {
      console.error(`queue ${batch.queue}: no consumer`);
      batch.retryAll({ delaySeconds: 60 });
      return;
    }
    const budget = newBudget("enforce");
    budget.label = `queue ${batch.queue} (${batch.messages.length})`;
    const env = budgeted(rawEnv, budget, BINDINGS);
    try {
      await runWith(budget, () => handler(batch, env));
    } catch (e) {
      console.error(
        `queue ${batch.queue}: ${(e as Error).message}${isNamed(e, "SubrequestBudgetExceeded") ? `: ${budget.log.join(", ")}` : ""}`,
      );
      throw e;
    } finally {
      // test:api's subrequest audit (tests/api/audit.ts) reads these from serve's log; off unless asked.
      if (rawEnv.AUDIT === "1")
        console.log(
          `audit queue ${batch.queue} ${auditKinds(batch.messages)} ${budget.used}`,
        );
    }
  },

  // The directory's sweep (src/directory/sweep.ts), every few minutes: under the same enforced
  // counter as a queue batch, since its cost is fixed by construction too.
  async scheduled(_controller, rawEnv): Promise<void> {
    const budget = newBudget("enforce");
    budget.label = "scheduled sweep";
    const env = budgeted(rawEnv, budget, BINDINGS);
    try {
      const r = await runWith(budget, () => sweepDirectory(env));
      if (r.settled + r.released + r.left > 0)
        console.log(
          `directory sweep: ${r.settled} settled, ${r.released} released, ${r.left} left`,
        );
    } catch (e) {
      console.error(
        `directory sweep: ${(e as Error).message}${isNamed(e, "SubrequestBudgetExceeded") ? `: ${budget.log.join(", ")}` : ""}`,
      );
      throw e;
    }
  },
} satisfies ExportedHandler<Env, QueueBody>;

export default handler;

/**
 * The web UI's way in (apps/web's `GatewayService` service binding names this entrypoint): the same
 * handler, but its /api/v3 and /api/graphql calls are the UI rendering pages for a signed-in
 * person, not an API client, so they aren't rate limited (docs/api/rate-limits.md "Rate limits"). A named
 * entrypoint is reachable only through a service binding, never from outside, so nothing a
 * client sends can claim it.
 */
/**
 * A signed-out page view of a public repository (apps/web's middleware, once per page): the client
 * address's page-view limit, on the anonymous limiter under its own key (one call). 204 within it,
 * 429 with Retry-After past it; no address (local development) isn't limited.
 */
async function anonymousPageView(
  env: Env,
  ip: string | null,
): Promise<Response> {
  const ok =
    ip === null || ip === ""
      ? true
      : await withinAnonLimit(env, `page:${clientKey(ip)}`);
  if (ok) return new Response(null, { status: 204 });
  return new Response(
    JSON.stringify({
      message:
        "You have viewed too many pages in a short time. Please wait before you try again.",
      retry_after: ANON_PAGE_RETRY_AFTER,
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "retry-after": String(ANON_PAGE_RETRY_AFTER),
      },
    },
  );
}
/** The anonymous limiter's period (wrangler.jsonc ratelimits: 60 s): how long a refused stranger waits. */
const ANON_PAGE_RETRY_AFTER = 60;

export class UiApi extends WorkerEntrypoint<Env> {
  override fetch(req: Request): Promise<Response> {
    // Only the web UI reaches this entrypoint (its service binding), so the client address it
    // passes is the one Cloudflare saw.
    if (req.method === "POST" && new URL(req.url).pathname === "/api/page-view")
      return anonymousPageView(this.env, req.headers.get(CLIENT_IP_HEADER));
    const run = () =>
      handler.fetch(
        req as Parameters<typeof handler.fetch>[0],
        this.env,
        this.ctx,
      );
    // A page view (the web UI marks the first call of each page it renders): charged once to the
    // signed-in account's "web" bucket by the verify() that call makes anyway; past it, the page
    // gets 429 with Retry-After (apps/web's middleware renders it). Anonymous pages aren't counted.
    if (req.headers.get(PAGE_VIEW_HEADER) !== "1") return asUi(run);
    return asUi(() =>
      metered(PAGE_VIEW, async (m) => {
        const res = await run();
        const r = m.rate;
        if (r?.refused === undefined) return res;
        await res.body?.cancel();
        return new Response(
          JSON.stringify({
            message:
              "You have viewed too many pages in a short time. Please wait before you try again.",
            retry_after: r.retryAfter,
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "retry-after": String(r.retryAfter),
            },
          },
        );
      }),
    );
  }
}
