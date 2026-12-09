import { type Env, json, publicOrigin, registry, repoStub, sha256Hex, timingSafeEqual, validAgentName, validRepoName } from "./env";
import { api } from "./api";
import { infoRefs, receivePack, uploadPack, wantsV2 } from "./git";
import { PART, packKey, validPackKey } from "./packstore";
import { BodyTooLarge, isStrict, MAX_REQUEST_BODY } from "./limits";
import { type BindingKind, budgeted, newBudget, runWith, SubrequestBudgetExceeded } from "./budget";

export { Registry } from "./registry";
export { Repo } from "./repo";

function isAdmin(req: Request, env: Env): boolean {
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "");
  return !!m && !!env.ACCEPTANCE_TOKEN && timingSafeEqual(m[1], env.ACCEPTANCE_TOKEN);
}

function newToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return "ghat_" + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const v = await req.json();
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isNameList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

async function acceptance(req: Request, env: Env, url: URL): Promise<Response> {
  if (!isAdmin(req, env)) return json({ error: "unauthorized" }, 401);
  const path = url.pathname;
  if (req.method === "POST" && path === "/acceptance/agents") {
    const body = await readJson(req);
    const name = body?.name;
    if (typeof name !== "string" || !validAgentName(name)) return json({ error: "invalid name" }, 400);
    const token = newToken();
    if (!(await registry(env).createAgent(name, await sha256Hex(token)))) return json({ error: "agent exists" }, 409);
    return json({ name, token }, 201);
  }
  if (req.method === "POST" && path === "/acceptance/repos") {
    const body = await readJson(req);
    const name = body?.name;
    const writers = body?.writers ?? [];
    const readers = body?.readers ?? [];
    if (typeof name !== "string" || !validRepoName(name)) return json({ error: "invalid name" }, 400);
    if (!isNameList(writers) || !isNameList(readers)) return json({ error: "writers and readers must be lists of names" }, 400);
    if (!(await registry(env).createRepo(name, writers, readers))) return json({ error: "repo exists" }, 409);
    return json({ url: `${publicOrigin(env, url)}/${name}.git` }, 201);
  }
  const m = /^\/acceptance\/repos\/([^/]+)\/log$/.exec(path);
  if (req.method === "GET" && m) {
    const name = decodeURIComponent(m[1]);
    if (!validRepoName(name) || !(await registry(env).repoExists(name))) return json({ error: "not found" }, 404);
    return json(await repoStub(env, name).log());
  }
  return json({ error: "not found" }, 404);
}

function basicAuth(req: Request): { name: string; token: string } | null {
  const m = /^Basic (.+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  let decoded: string;
  try {
    decoded = atob(m[1]);
  } catch {
    return null;
  }
  const i = decoded.indexOf(":");
  if (i < 0) return null;
  return { name: decoded.slice(0, i), token: decoded.slice(i + 1) };
}

const challenge = () =>
  new Response("authentication required\n", {
    status: 401,
    headers: { "www-authenticate": 'Basic realm="githost", charset="UTF-8"' },
  });

async function git(req: Request, env: Env, url: URL, repo: string, rest: string): Promise<Response> {
  let service: string | null = null;
  if (rest === "info/refs" && req.method === "GET") {
    service = url.searchParams.get("service");
    if (service !== "git-upload-pack" && service !== "git-receive-pack")
      return new Response("only the smart HTTP protocol is supported\n", { status: 403 });
  } else if ((rest === "git-upload-pack" || rest === "git-receive-pack") && req.method === "POST") {
    service = rest;
  } else {
    return new Response("not found\n", { status: 404 });
  }
  const creds = basicAuth(req);
  if (!creds) return challenge();
  const auth = await registry(env).authorize(repo, creds.name, await sha256Hex(creds.token));
  if (!auth.authenticated) return challenge();
  if (!auth.role) return new Response(auth.repoExists ? "forbidden\n" : "repository not found\n", { status: auth.repoExists ? 403 : 404 });
  const write = service === "git-receive-pack";
  if (write && auth.role !== "writer") return new Response("forbidden: read-only access\n", { status: 403 });

  if (rest === "info/refs") return infoRefs(env, repo, service, wantsV2(req));
  if (write) return receivePack(env, repo, creds.name, req, auth.principal && auth.access ? { principal: auth.principal, access: auth.access } : undefined);
  return uploadPack(env, repo, req);
}

/**
 * The engine's door to R2. Each request makes one R2 call (charter: bounded subrequests) and
 * carries at most PART bytes (bounded bodies); the engine drives multipart loops.
 *   GET    /internal/packs/<key>                         the whole pack, streamed (one get)
 *   PUT    /internal/packs/<key>                         a pack of at most PART bytes (one put)
 *   POST   /internal/packs/<key>/uploads                 → {uploadId}
 *   PUT    /internal/packs/<key>/uploads/<id>/<n>        part n (1-based, at most PART) → {partNumber, etag}
 *   POST   /internal/packs/<key>/uploads/<id>/complete   [{partNumber, etag}] → 201
 *   DELETE /internal/packs/<key>/uploads/<id>            abort
 */
async function internal(req: Request, env: Env, url: URL): Promise<Response> {
  if (!env.INTERNAL_SECRET || !timingSafeEqual(req.headers.get("x-githost-secret") ?? "", env.INTERNAL_SECRET))
    return new Response("forbidden\n", { status: 403 });
  const m = /^\/internal\/packs\/([^/]+\/[^/]+)(?:\/uploads(?:\/([^/]+)(?:\/(\d+|complete))?)?)?$/.exec(url.pathname);
  if (!m || !validPackKey(m[1])) return new Response("not found\n", { status: 404 });
  const [, key, uploadId, part] = m;
  const isUpload = url.pathname.includes("/uploads");
  const sized = (): number | Response => {
    const len = Number(req.headers.get("content-length"));
    return req.body && len > 0 && len <= PART ? len : new Response(`body of 1..${PART} bytes with a length required\n`, { status: 411 });
  };
  if (!isUpload && req.method === "GET") {
    const obj = await env.PACKS.get(packKey(key));
    if (!obj) return new Response("not found\n", { status: 404 });
    return new Response(obj.body, { headers: { "content-length": String(obj.size), "content-type": "application/octet-stream" } });
  }
  if (!isUpload && req.method === "PUT") {
    const len = sized();
    if (len instanceof Response) return len;
    await env.PACKS.put(packKey(key), req.body);
    return new Response(null, { status: 201 });
  }
  if (isUpload && !uploadId && req.method === "POST") {
    const up = await env.PACKS.createMultipartUpload(packKey(key));
    return json({ uploadId: up.uploadId }, 201);
  }
  if (uploadId) {
    const up = env.PACKS.resumeMultipartUpload(packKey(key), uploadId);
    if (part && part !== "complete" && req.method === "PUT") {
      const len = sized();
      if (len instanceof Response) return len;
      const p = await up.uploadPart(Number(part), req.body!);
      return json({ partNumber: p.partNumber, etag: p.etag });
    }
    if (part === "complete" && req.method === "POST") {
      const parts = (await req.json()) as R2UploadedPart[];
      await up.complete(parts);
      return new Response(null, { status: 201 });
    }
    if (!part && req.method === "DELETE") {
      await up.abort();
      return new Response(null, { status: 204 });
    }
  }
  return new Response("not found\n", { status: 404 });
}

async function route(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/healthz") return new Response(`ok ${env.RUN_ID ?? ""}\n`);
    if (path.startsWith("/acceptance/")) return acceptance(req, env, url);
    if (path.startsWith("/api/")) return api(req, env, url);
    if (path.startsWith("/internal/")) return internal(req, env, url);
    const m = /^\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(path);
    if (m && validRepoName(m[1])) return git(req, env, url, m[1], m[2]);
    // Everything else is the web UI (apps/web), reached through a service binding.
    if (env.WEB && !path.startsWith("/api/")) return env.WEB.fetch(req);
    return new Response("not found\n", { status: 404 });
}

/** How src/budget.ts counts each binding; any other object binding counts every call. */
const BINDINGS: Record<string, BindingKind> = { REGISTRY: "durable-object", REPO: "durable-object", PACKS: "r2", WEB: "service" };

export default {
  // Every request gets its own subrequest budget; every binding it uses counts against it.
  async fetch(req, rawEnv): Promise<Response> {
    const path = new URL(req.url).pathname;
    // The JSON API and the UI are bounded by construction (cross-repository views are one
    // Registry call), so they enforce in every mode; git and /internal follow SUBREQUEST_BUDGET.
    const bounded = !/^\/(internal|acceptance)\//.test(path) && !/^\/[^/]+?(\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.test(path);
    const budget = newBudget(bounded ? "enforce" : rawEnv.SUBREQUEST_BUDGET);
    budget.label = `${req.method} ${new URL(req.url).pathname}`;
    if (isStrict(rawEnv) && Number(req.headers.get("content-length") ?? 0) > MAX_REQUEST_BODY)
      return new Response(`request body exceeds ${MAX_REQUEST_BODY} bytes\n`, { status: 413 });
    const env = budgeted(rawEnv, budget, BINDINGS);
    let res: Response;
    try {
      res = await runWith(budget, () => route(req, env));
    } catch (e) {
      if (e instanceof BodyTooLarge) return new Response(`${e.message}\n`, { status: 502 });
      if (!(e instanceof SubrequestBudgetExceeded)) throw e;
      console.error(`${req.method} ${new URL(req.url).pathname}: ${e.message}: ${budget.log.join(", ")}`);
      res = new Response(`${e.message}\n`, { status: 500 });
    }
    // Subrequests made while a streamed body is read are counted (and enforced) but come
    // after this header.
    if (res.status === 101 || res.webSocket) return res;
    const out = new Response(res.body, res);
    out.headers.set("x-githost-subrequests", String(budget.used));
    return out;
  },
} satisfies ExportedHandler<Env>;
