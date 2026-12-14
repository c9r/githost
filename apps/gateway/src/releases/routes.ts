// Tags and releases, GitHub v3-shaped (docs/api/releases.md, "Tags and releases"). code-releases.
//
// Every handler makes a fixed number of subrequests: the mount's authentication and access
// (2), then at most a Repo DO state or lookup, one engine call and one or two R2 calls.
// Asset bytes never sit in Worker memory: uploads pipe the request body to R2 (one put, or one
// multipart part per request, at most PART bytes), downloads pipe one R2 get to the client.
import { authorize } from "../auth/authorize";
import { parseRepo, storageKey } from "../accounts/names";
import { engineFetch } from "../budget";
import { codeJson } from "../code/engine";
import { type Env, json, publicOrigin, repoStub } from "../env";
import { MAX_REQUEST_BODY } from "../limits";
import { ghRefusal } from "../plans/plans-refusal";
import { PART } from "../packstore";
import type { Actor, RefRow, Update } from "../repo";
import { param } from "../api/param";
import { ghError, type Route, type V3Ctx } from "../v3mount";
import { validRefName, ZERO_ID } from "../wire";
import {
  type AssetRow,
  assetKey,
  type NewRelease,
  type Release,
  type ReleasePatch,
} from "./store";
import { assetJson, type Base, releaseJson } from "./shape";
import { candidates, link, type Resolved } from "./autolink";
import { lookupAccounts } from "../registry-client";
import { nodeId as gqlNodeId } from "../api/graphql/ids";

/** R2's smallest multipart part (all but the last). */
const MIN_PART = 5 << 20;
const HEX40 = /^[0-9a-f]{40}$/;
const TAGS = "refs/tags/";

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();
const nodeId = (prefix: string, id: number | string) => btoa(`${prefix}_${id}`);
/** A ref's node id as GraphQL gives it (api/graphql/ids.ts, Ref keyed by the full ref name). */
const refNode = (c: V3Ctx, ref: string) =>
  gqlNodeId(
    "Ref",
    { id: c.repo.id, owner: c.repo.owner, name: c.repo.name },
    ref,
  );
const actorOf = (c: V3Ctx): Actor => ({
  repo: c.repo.handle,
  name: c.principal.name,
  kind: c.principal.kind,
});

function base(c: V3Ctx) {
  const origin = publicOrigin(c.env, c.url);
  return {
    origin,
    api: `${origin}/api/v3/repos/${c.repo.full}`,
    web: `${origin}/${c.repo.full}`,
  };
}

/** The origin and repository the shapes (shape.ts) build URLs from. */
const shapeBase = (c: V3Ctx): Base => ({
  origin: publicOrigin(c.env, c.url),
  full: c.repo.full,
});
const assetOut = (c: V3Ctx, a: AssetRow, tag: string) =>
  assetJson(shapeBase(c), a, tag);
const releaseOut = (c: V3Ctx, r: Release) => releaseJson(shapeBase(c), r);

/**
 * GitHub's `application/vnd.github.html+json` (or `full+json`): each release also carries
 * `body_html`, its notes rendered by the engine's markdown, as READMEs are. One engine call for
 * the whole page, none when no release has notes.
 */
async function withHtml(
  c: V3Ctx,
  rs: ReturnType<typeof releaseOut>[],
): Promise<(ReturnType<typeof releaseOut> & { body_html?: string })[]> {
  const accept = c.req.headers.get("accept") ?? "";
  if (!/vnd\.github\.(html|full)\+json/.test(accept)) return rs;
  if (!rs.some((r) => (r.body ?? "") !== ""))
    return rs.map((r) => ({ ...r, body_html: "" }));
  // Autolinks (./autolink.ts): candidates from every body, then one fixed call each, in
  // parallel: Repo linkFacts (issue numbers, and packs when there are commit ids), Registry
  // accounts; then the one engine call renders and resolves the ids. With auth (3) and the
  // release read (1): at most 7 subrequests.
  const cand = rs.map((r) => candidates(r.body ?? "", c.repo.full));
  const numbers = [...new Set(cand.flatMap((x) => x.numbers))];
  const logins = [
    ...new Set(cand.flatMap((x) => x.logins.map((l) => l.toLowerCase()))),
  ].slice(0, 100);
  const shas = [...new Set(cand.flatMap((x) => x.shas))].slice(0, 100);
  const [facts, accounts] = await Promise.all([
    numbers.length > 0 || shas.length > 0
      ? c.stub.linkFacts(numbers, shas.length > 0)
      : { issues: [], packs: [] },
    logins.length > 0 ? lookupAccounts(c.env, logins) : [],
  ]);
  const kinds = facts.issues;
  const out = await codeJson<{
    html: string[];
    commits?: Record<string, string | null>;
  }>(c.env, c.repo.key, "markdown", facts.packs, {
    docs: rs.map((r) => r.body ?? ""),
    shas,
  });
  const resolved: Resolved = {
    full: c.repo.full,
    // Root-relative, as README links are: right on this host's pages whichever origin served them.
    origin: "",
    issues: new Map(kinds.map((k) => [k.number, k.pull])),
    accounts: new Map(accounts.map((a) => [a.login.toLowerCase(), a.type])),
    commits: new Map(
      Object.entries(out.commits ?? {}).filter(
        (e): e is [string, string] => e[1] !== null,
      ),
    ),
  };
  return rs.map((r, i) => ({
    ...r,
    body_html: link(out.html[i] ?? "", resolved),
  }));
}

const validationFailed = (field: string, code: string, message?: string) =>
  ghError(422, "Validation Failed", {
    errors: [
      {
        resource: "Release",
        field,
        code,
        ...(message !== undefined ? { message } : {}),
      },
    ],
  });

async function jsonBody(
  req: Request,
): Promise<Record<string, unknown> | undefined> {
  try {
    const v: unknown = await req.json();
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** A query number, or `fallback` when it's missing, NaN or 0. */
function count(raw: string | null, fallback: number): number {
  const n = Number(raw ?? fallback);
  return Number.isNaN(n) || n === 0 ? fallback : n;
}

/** `per_page` (≤100, default 30) and `page` (1-based). */
function paging(url: URL): { per: number; page: number } {
  const per = Math.min(
    Math.max(count(url.searchParams.get("per_page"), 30), 1),
    100,
  );
  const page = Math.max(count(url.searchParams.get("page"), 1), 1);
  return { per, page };
}

/** A page of `rows` (fetched with one extra to know whether there's more), with Link headers. */
function paged<T>(
  url: URL,
  rows: T[],
  per: number,
  page: number,
  out: (r: T) => unknown,
): Response {
  const more = rows.length > per;
  const res = json(rows.slice(0, per).map(out));
  const links: string[] = [];
  const at = (p: number) => {
    const u = new URL(url);
    u.searchParams.set("page", String(p));
    u.searchParams.set("per_page", String(per));
    return `<${u.toString()}>`;
  };
  if (more) links.push(`${at(page + 1)}; rel="next"`);
  if (page > 1)
    links.push(`${at(page - 1)}; rel="prev"`, `${at(1)}; rel="first"`);
  if (links.length > 0) res.headers.set("link", links.join(", "));
  return res;
}

// ---- output shapes ----

function refOut(c: V3Ctx, r: RefRow) {
  const b = base(c);
  const type = r.peeled === null ? "commit" : "tag";
  return {
    ref: r.name,
    node_id: refNode(c, r.name),
    url: `${b.api}/git/${r.name}`,
    object: {
      sha: r.oid,
      type,
      url: `${b.api}/git/${type === "tag" ? "tags" : "commits"}/${r.oid}`,
    },
  };
}

// ---- tags ----

async function listTags(c: V3Ctx): Promise<Response> {
  const { per, page } = paging(c.url);
  const rows = await c.stub.refsPage(TAGS, per + 1, (page - 1) * per);
  const b = base(c);
  return paged(c.url, rows, per, page, (r) => {
    const name = r.name.slice(TAGS.length);
    const sha = r.peeled ?? r.oid;
    return {
      name,
      commit: { sha, url: `${b.api}/commits/${sha}` },
      zipball_url: `${b.api}/zipball/${name}`,
      tarball_url: `${b.api}/tarball/${name}`,
      node_id: refNode(c, r.name),
    };
  });
}

/** `git/refs/tags[/<prefix>]` (exact ref → one object, else the refs under it), `git/matching-refs/tags[/<prefix>]`, `git/ref/tags/<name>`. */
function gitRefs(mode: "refs" | "matching" | "ref") {
  return async (c: V3Ctx): Promise<Response> => {
    const rest = c.params.rest ?? "";
    const name = TAGS + rest;
    if (mode !== "matching" && rest !== "") {
      const one = await c.stub.ref(name);
      if (one !== null) return json(refOut(c, one));
      if (mode === "ref") return ghError(404, "Not Found");
    }
    const { per, page } = paging(c.url);
    const rows = await c.stub.refsPage(name, per + 1, (page - 1) * per, false);
    if (mode === "refs" && rest !== "" && rows.length === 0)
      return ghError(404, "Not Found");
    return paged(c.url, rows, per, page, (r) => refOut(c, r));
  };
}

async function engineJson<T>(
  c: V3Ctx,
  action: string,
  packs: string[],
  payload: Record<string, unknown>,
): Promise<T> {
  const res = await engineFetch(
    c.env,
    `${c.env.ENGINE_URL}/repos/${c.repo.key}/${action}`,
    {
      method: "POST",
      headers: {
        "x-githost-secret": c.env.INTERNAL_SECRET ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...payload, packs }),
    },
  );
  if (!res.ok)
    throw new Error(`engine ${action}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

type TagObject = {
  sha: string;
  tag: string;
  message: string;
  tagger: { name: string; email: string; at: number } | null;
  object: { sha: string; type: string };
  signature: string | null;
};

async function gitTag(c: V3Ctx): Promise<Response> {
  const sha = param(c, "sha");
  if (!HEX40.test(sha)) return ghError(404, "Not Found");
  const state = await c.stub.stateFor([]); // packs only
  const [t = null] = await engineJson<(TagObject | null)[]>(
    c,
    "tags",
    state.packs,
    { oids: [sha] },
  );
  if (t === null) return ghError(404, "Not Found");
  const b = base(c);
  const kind =
    t.object.type === "tag"
      ? "tags"
      : t.object.type === "tree"
        ? "trees"
        : t.object.type === "blob"
          ? "blobs"
          : "commits";
  return json({
    node_id: nodeId("TAG", t.sha),
    tag: t.tag,
    sha: t.sha,
    url: `${b.api}/git/tags/${t.sha}`,
    message: t.message,
    tagger:
      t.tagger !== null
        ? { name: t.tagger.name, email: t.tagger.email, date: iso(t.tagger.at) }
        : null,
    object: {
      sha: t.object.sha,
      type: t.object.type,
      url: `${b.api}/git/${kind}/${t.object.sha}`,
    },
    verification: {
      verified: false,
      reason: t.signature === null ? "unsigned" : "unknown_key",
      signature: t.signature,
      payload: null,
      verified_at: null,
    },
  });
}

// ---- releases ----

const canWrite = (c: V3Ctx) => c.can("contents:write");

/** `target_commitish` (branch, tag, full ref or commit id; default: the default branch) → a commit id. */
async function resolveTarget(
  c: V3Ctx,
  target: string | undefined,
): Promise<{ oid: string; target: string } | Response> {
  // The target's candidate refs (and HEAD) only (Repo.stateFor), not every ref.
  const state = await c.stub.stateFor([target ?? null]);
  const t = target ?? state.head?.replace(/^refs\/heads\//, "");
  if (t === undefined)
    return validationFailed(
      "target_commitish",
      "invalid",
      "the repository is empty; push a commit first",
    );
  for (const name of [t, `refs/heads/${t}`, `refs/tags/${t}`]) {
    const r = state.refs.find((x) => x.name === name);
    if (r !== undefined) return { oid: r.peeled ?? r.oid, target: t };
  }
  if (HEX40.test(t)) {
    const [commit = null] = await engineJson<(object | null)[]>(
      c,
      "commits",
      state.packs,
      { oids: [t] },
    );
    if (commit !== null) return { oid: t, target: t };
  }
  return validationFailed(
    "target_commitish",
    "invalid",
    `${t} is not a branch, tag or commit in this repository`,
  );
}

/** The tag a published release needs, if it doesn't exist yet: an update creating it, or an error. */
async function tagUpdate(
  c: V3Ctx,
  tag: string,
  target: string | undefined,
): Promise<Update | undefined | Response> {
  const ref = TAGS + tag;
  if ((await c.stub.ref(ref)) !== null) return undefined;
  // Ref scope and protected patterns, as for a push of the tag.
  const d = c.auth.can("contents:write", ref);
  if (!d.ok)
    return ghError(d.status, `cannot create ${ref}: ${d.reason}`, {
      hint: d.hint ?? "release a tag that exists, or one inside your ref scope",
    });
  const t = await resolveTarget(c, target);
  if (t instanceof Response) return t;
  return { ref, old: ZERO_ID, new: t.oid, peeled: null };
}

function fields(v: Record<string, unknown>): ReleasePatch | Response {
  const out: ReleasePatch = {};
  const s = (k: string, max: number) => {
    const x = v[k];
    if (x === undefined) return undefined;
    if (x === null) return null;
    if (typeof x !== "string" || x.length > max)
      throw validationFailed(k, "invalid");
    return x;
  };
  const b = (k: string) => {
    const x = v[k];
    if (x === undefined || x === null) return undefined;
    if (typeof x !== "boolean") throw validationFailed(k, "invalid");
    return x;
  };
  try {
    const tag = s("tag_name", 250);
    if (tag === null) return validationFailed("tag_name", "missing_field");
    if (tag !== undefined) {
      if (tag === "" || !validRefName(TAGS + tag))
        return validationFailed("tag_name", "invalid");
      out.tag = tag;
    }
    const target = s("target_commitish", 250);
    if (typeof target === "string" && target !== "") out.target = target;
    const name = s("name", 1000);
    if (name !== undefined) out.name = name;
    const body = s("body", 125_000);
    if (body !== undefined) out.body = body;
    const draft = b("draft");
    if (draft !== undefined) out.draft = draft;
    const pre = b("prerelease");
    if (pre !== undefined) out.prerelease = pre;
  } catch (e) {
    if (e instanceof Response) return e;
    throw e;
  }
  return out;
}

function saved(
  c: V3Ctx,
  r: { error: string | undefined; release: Release | undefined },
  status: number,
): Response {
  if (r.error === "tag taken")
    return validationFailed("tag_name", "already_exists");
  if (r.error === "stale")
    return ghError(409, "the tag changed while the release was saved; retry");
  if (r.error !== undefined || r.release === undefined)
    return ghError(404, "Not Found");
  const res = json(releaseOut(c, r.release), status);
  if (status === 201) res.headers.set("location", releaseOut(c, r.release).url);
  return res;
}

async function createRelease(c: V3Ctx): Promise<Response> {
  const v = await jsonBody(c.req);
  if (v === undefined) return ghError(400, "Problems parsing JSON");
  const f = fields(v);
  if (f instanceof Response) return f;
  if (f.tag === undefined) return validationFailed("tag_name", "missing_field");
  const r: NewRelease = {
    tag: f.tag,
    target: f.target ?? "",
    name: f.name ?? null,
    body: f.body ?? null,
    draft: f.draft === true,
    prerelease: f.prerelease === true,
  };
  let tag: Update | undefined;
  if (!r.draft) {
    const t = await tagUpdate(c, r.tag, f.target);
    if (t instanceof Response) return t;
    tag = t;
  }
  if (r.target === "")
    r.target = ((await c.stub.stateFor([])).head ?? "refs/heads/main").replace(
      /^refs\/heads\//,
      "",
    );
  return saved(
    c,
    await c.stub.saveRelease(actorOf(c), undefined, r, tag, shapeBase(c)),
    201,
  );
}

const releaseId = (c: V3Ctx) => {
  const id = Number(c.params.id);
  return Number.isInteger(id) && id > 0 ? id : undefined;
};

async function getRelease(c: V3Ctx): Promise<Response> {
  const id = releaseId(c);
  const r =
    id !== undefined ? await c.stub.getRelease({ id }, canWrite(c)) : undefined;
  return r !== undefined
    ? json((await withHtml(c, [releaseOut(c, r)]))[0])
    : ghError(404, "Not Found");
}

async function patchRelease(c: V3Ctx): Promise<Response> {
  const id = releaseId(c);
  if (id === undefined) return ghError(404, "Not Found");
  const v = await jsonBody(c.req);
  if (v === undefined) return ghError(400, "Problems parsing JSON");
  const f = fields(v);
  if (f instanceof Response) return f;
  const cur = await c.stub.getRelease({ id }, true);
  if (cur === undefined) return ghError(404, "Not Found");
  let tag: Update | undefined;
  if (!(f.draft ?? cur.draft !== 0)) {
    const t = await tagUpdate(c, f.tag ?? cur.tag, f.target ?? cur.target);
    if (t instanceof Response) return t;
    tag = t;
  }
  return saved(
    c,
    await c.stub.saveRelease(actorOf(c), id, f, tag, shapeBase(c)),
    200,
  );
}

async function deleteRelease(c: V3Ctx): Promise<Response> {
  const id = releaseId(c);
  if (id === undefined) return ghError(404, "Not Found");
  const ids = await c.stub.deleteRelease(actorOf(c), id, shapeBase(c));
  if (ids === undefined) return ghError(404, "Not Found");
  // At most MAX_ASSETS keys: one batched R2 delete.
  if (ids.length > 0)
    await c.env.PACKS.delete(ids.map((a) => assetKey(c.repo.key, id, a)));
  return new Response(null, { status: 204 });
}

// ---- assets ----

/** GitHub's rule: characters outside a safe set become ".". */
function assetName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const n = raw.replace(/[^A-Za-z0-9._+@~-]/g, ".").replace(/^\.+$/, "");
  return n !== "" && n.length <= 255 ? n : undefined;
}

async function reserve(
  c: V3Ctx,
  id: number,
  size: number,
  uploadId: string | null,
) {
  const name = assetName(c.url.searchParams.get("name") ?? undefined);
  if (name === undefined)
    return ghError(422, "Validation Failed", {
      errors: [
        { resource: "ReleaseAsset", field: "name", code: "missing_field" },
      ],
    });
  const contentType = c.req.headers.get("content-type");
  const out = await c.stub.reserveAsset(actorOf(c), id, {
    name,
    label: c.url.searchParams.get("label"),
    contentType:
      contentType === null || contentType === ""
        ? "application/octet-stream"
        : contentType,
    size,
    uploadId,
  });
  if (out === "no release") return ghError(404, "Not Found");
  if (out === "exists")
    return ghError(422, "Validation Failed", {
      errors: [
        { resource: "ReleaseAsset", field: "name", code: "already_exists" },
      ],
    });
  if (out === "full")
    return ghError(422, "a release holds at most 1000 assets");
  if ("refused" in out) {
    // Plans: no room in the owner's storage (M6), refused before anything is stored.
    const g = ghRefusal(out.refused, publicOrigin(c.env, c.url));
    return ghError(403, g.message, g.extra);
  }
  return out;
}

/** `POST …/releases/{id}/assets?name=&label=`: the body is the asset, up to the request cap, one R2 put. */
async function uploadAsset(c: V3Ctx): Promise<Response> {
  const id = releaseId(c);
  if (id === undefined) return ghError(404, "Not Found");
  const len = Number(c.req.headers.get("content-length"));
  if (
    c.req.body === null ||
    !(len >= 0) ||
    !c.req.headers.has("content-length")
  )
    return ghError(
      411,
      "a Content-Length is required; for assets over 100 MB use …/assets/uploads (multipart)",
    );
  if (len > MAX_REQUEST_BODY)
    return ghError(
      413,
      `one request carries at most ${MAX_REQUEST_BODY} bytes; use …/assets/uploads (multipart)`,
    );
  const r = await reserve(c, id, len, null);
  if (r instanceof Response) return r;
  await c.env.PACKS.put(assetKey(c.repo.key, id, r.asset.id), c.req.body, {
    httpMetadata: { contentType: r.asset.contentType },
  });
  const done = await c.stub.finishAsset(r.asset.id, len);
  if (done === undefined) return ghError(404, "Not Found");
  return json(assetOut(c, done, r.tag), 201);
}

/**
 * Ours, for assets over one request: `POST …/releases/{id}/assets/uploads?name=&label=&size=`
 * starts an R2 multipart upload → `{id, part_size, parts, parts_url, complete_url}`. `part_size`
 * defaults to 64 MiB; a smaller one (at least 5 MiB, R2's minimum) may be asked for. Then
 * `PUT …/releases/assets/{asset}/parts/{n}` per part (≤ part_size; all but the last exactly
 * part_size), and `POST …/releases/assets/{asset}/complete` with `{parts: [{part_number, etag}]}`.
 */
async function startMultipart(c: V3Ctx): Promise<Response> {
  const id = releaseId(c);
  if (id === undefined) return ghError(404, "Not Found");
  const size = Number(c.url.searchParams.get("size") ?? 0);
  if (!Number.isInteger(size) || size < 0)
    return ghError(422, "size must be a byte count");
  const part = Number(c.url.searchParams.get("part_size") ?? PART);
  if (!Number.isInteger(part) || part < MIN_PART || part > PART)
    return ghError(422, `part_size must be ${MIN_PART}..${PART}`);
  // The R2 key needs the asset id, so reserve first, then start the upload and record its id.
  const r = await reserve(c, id, size, null);
  if (r instanceof Response) return r;
  const key = assetKey(c.repo.key, id, r.asset.id);
  const up = await c.env.PACKS.createMultipartUpload(key, {
    httpMetadata: { contentType: r.asset.contentType },
  });
  const again = await c.stub.reserveAsset(actorOf(c), id, {
    name: r.asset.name,
    label: r.asset.label,
    contentType: r.asset.contentType,
    size,
    uploadId: up.uploadId,
  });
  if (typeof again === "string" || "refused" in again)
    return ghError(409, "the asset changed; retry");
  const b = base(c);
  return json(
    {
      ...assetOut(c, again.asset, r.tag),
      part_size: part,
      parts: Math.max(1, Math.ceil(size / part)),
      parts_url: `${b.api}/releases/assets/${r.asset.id}/parts/{part_number}`,
      complete_url: `${b.api}/releases/assets/${r.asset.id}/complete`,
    },
    201,
  );
}

const assetId = (c: V3Ctx) => {
  const id = Number(c.params.asset);
  return Number.isInteger(id) && id > 0 ? id : undefined;
};

async function uploadPart(c: V3Ctx): Promise<Response> {
  const id = assetId(c);
  const n = Number(c.params.n);
  if (!Number.isInteger(n) || n < 1 || n > 10000)
    return ghError(422, "part number must be 1..10000");
  const len = Number(c.req.headers.get("content-length"));
  if (c.req.body === null || !(len > 0 && len <= PART))
    return ghError(
      411,
      `a part of 1..${PART} bytes with a Content-Length is required`,
    );
  const a = id !== undefined ? await c.stub.asset(id) : undefined;
  if (a === undefined || a.state !== "starter" || a.uploadId === null)
    return ghError(404, "no upload in progress for this asset");
  const p = await c.env.PACKS.resumeMultipartUpload(
    assetKey(c.repo.key, a.release, a.id),
    a.uploadId,
  ).uploadPart(n, c.req.body);
  return json({ part_number: p.partNumber, etag: p.etag });
}

/** One `{part_number, etag}` of a multipart completion body. */
const isPart = (p: unknown): p is { part_number: number; etag: string } =>
  typeof p === "object" &&
  p !== null &&
  "part_number" in p &&
  Number.isInteger(p.part_number) &&
  "etag" in p &&
  typeof p.etag === "string";

async function completeMultipart(c: V3Ctx): Promise<Response> {
  const id = assetId(c);
  const v = await jsonBody(c.req);
  const raw: unknown = v?.parts;
  if (!Array.isArray(raw))
    return ghError(422, "parts must be [{part_number, etag}]");
  const parts: unknown[] = raw;
  if (parts.length === 0 || !parts.every(isPart))
    return ghError(422, "parts must be [{part_number, etag}]");
  const a = id !== undefined ? await c.stub.asset(id) : undefined;
  if (a === undefined || a.state !== "starter" || a.uploadId === null)
    return ghError(404, "no upload in progress for this asset");
  const obj = await c.env.PACKS.resumeMultipartUpload(
    assetKey(c.repo.key, a.release, a.id),
    a.uploadId,
  ).complete(
    parts.map((p) => ({
      partNumber: p.part_number,
      etag: p.etag,
    })),
  );
  const done = await c.stub.finishAsset(a.id, obj.size);
  if (done === undefined) return ghError(404, "Not Found");
  const r = await c.stub.getRelease({ id: a.release }, true);
  return json(assetOut(c, done, r?.tag ?? ""), 200);
}

async function listAssets(c: V3Ctx): Promise<Response> {
  const id = releaseId(c);
  const r =
    id !== undefined ? await c.stub.getRelease({ id }, canWrite(c)) : undefined;
  if (r === undefined) return ghError(404, "Not Found");
  const { per, page } = paging(c.url);
  return paged(
    c.url,
    r.assets.slice((page - 1) * per, page * per + 1),
    per,
    page,
    (a) => assetOut(c, a, r.tag),
  );
}

/** Stream an asset's bytes from R2: one get. */
async function streamAsset(
  env: Env,
  repo: string,
  a: AssetRow,
  req: Request,
): Promise<Response> {
  const obj = await env.PACKS.get(assetKey(repo, a.release, a.id));
  if (obj === null) return ghError(404, "Not Found");
  return new Response(req.method === "HEAD" ? null : obj.body, {
    headers: {
      "content-type": a.contentType,
      "content-length": String(obj.size),
      "content-disposition": `attachment; filename="${a.name}"`,
      // The uploader chose the content type: a browser mustn't sniff it into something it runs.
      "x-content-type-options": "nosniff",
      etag: obj.httpEtag,
    },
  });
}

async function getAsset(c: V3Ctx): Promise<Response> {
  const id = assetId(c);
  if (id === undefined) return ghError(404, "Not Found");
  if (
    (c.req.headers.get("accept") ?? "").includes("application/octet-stream")
  ) {
    const a = await c.stub.downloadAsset({ id }, canWrite(c));
    return a !== undefined
      ? streamAsset(c.env, c.repo.key, a, c.req)
      : ghError(404, "Not Found");
  }
  const a = await c.stub.asset(id);
  const r =
    a !== undefined
      ? await c.stub.getRelease({ id: a.release }, canWrite(c))
      : undefined;
  return a !== undefined && r !== undefined
    ? json(assetOut(c, a, r.tag))
    : ghError(404, "Not Found");
}

async function patchAsset(c: V3Ctx): Promise<Response> {
  const id = assetId(c);
  const v = await jsonBody(c.req);
  if (id === undefined || v === undefined)
    return id !== undefined
      ? ghError(400, "Problems parsing JSON")
      : ghError(404, "Not Found");
  const name =
    v.name === undefined
      ? undefined
      : assetName(typeof v.name === "string" ? v.name : undefined);
  if (v.name !== undefined && name === undefined)
    return ghError(422, "Validation Failed", {
      errors: [{ resource: "ReleaseAsset", field: "name", code: "invalid" }],
    });
  const label =
    typeof v.label === "string" ? v.label.slice(0, 1000) : undefined;
  const a = await c.stub.patchAsset(id, name, label);
  if (a === "exists")
    return ghError(422, "Validation Failed", {
      errors: [
        { resource: "ReleaseAsset", field: "name", code: "already_exists" },
      ],
    });
  if (a === undefined) return ghError(404, "Not Found");
  const r = await c.stub.getRelease({ id: a.release }, true);
  return json(assetOut(c, a, r?.tag ?? ""));
}

async function deleteAsset(c: V3Ctx): Promise<Response> {
  const id = assetId(c);
  const a = id !== undefined ? await c.stub.deleteAsset(id) : undefined;
  if (a === undefined) return ghError(404, "Not Found");
  const key = assetKey(c.repo.key, a.release, a.id);
  if (a.uploadId !== null)
    await c.env.PACKS.resumeMultipartUpload(key, a.uploadId)
      .abort()
      .catch(() => {});
  await c.env.PACKS.delete(key);
  return new Response(null, { status: 204 });
}

/**
 * `GET /<owner>/<repo>/releases/download/<tag>/<name>`: `browser_download_url`. Any credential
 * the API takes (session cookie, Basic, Bearer). Three subrequests: authorize,
 * the asset lookup, one R2 get.
 */
export async function browserDownload(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const [, owner, name, tagPath, file] =
    /^\/([^/]+)\/([^/]+)\/releases\/download\/(.+)\/([^/]+)$/.exec(
      url.pathname,
    ) ?? [];
  if (
    owner === undefined ||
    name === undefined ||
    tagPath === undefined ||
    file === undefined ||
    (req.method !== "GET" && req.method !== "HEAD")
  )
    return null;
  let rn;
  try {
    rn = parseRepo(`${decodeURIComponent(owner)}/${decodeURIComponent(name)}`);
  } catch {
    return null;
  }
  if (rn === null) return null;
  const auth = await authorize(env, req, rn);
  const read = auth.can("contents:read");
  if (!read.ok)
    return read.status === 401 || auth.badCredentials
      ? new Response("authentication required\n", {
          status: 401,
          headers: {
            "www-authenticate": 'Basic realm="githost", charset="UTF-8"',
          },
        })
      : new Response("not found\n", { status: 404 });
  const writer = auth.can("contents:write").ok;
  const tag = tagPath.split("/").map(decodeURIComponent).join("/");
  const policy = auth.policy;
  if (policy === null) return new Response("not found\n", { status: 404 });
  const asset = await repoStub(env, rn.full).downloadAsset(
    { tag, name: decodeURIComponent(file) },
    writer,
  );
  if (asset === undefined) return new Response("not found\n", { status: 404 });
  return streamAsset(env, storageKey(policy.id), asset, req);
}

// ---- the table ----

const R = "/repos/:owner/:repo";
const READ = "contents:read";
const WRITE = "contents:write";

export const routes: Route[] = [
  { method: "GET", pattern: `${R}/tags`, action: READ, handler: listTags },
  {
    method: "GET",
    pattern: `${R}/git/refs/tags`,
    action: READ,
    handler: gitRefs("refs"),
  },
  {
    method: "GET",
    pattern: `${R}/git/refs/tags/*rest`,
    action: READ,
    handler: gitRefs("refs"),
  },
  {
    method: "GET",
    pattern: `${R}/git/matching-refs/tags`,
    action: READ,
    handler: gitRefs("matching"),
  },
  {
    method: "GET",
    pattern: `${R}/git/matching-refs/tags/*rest`,
    action: READ,
    handler: gitRefs("matching"),
  },
  {
    method: "GET",
    pattern: `${R}/git/ref/tags/*rest`,
    action: READ,
    handler: gitRefs("ref"),
  },
  {
    method: "GET",
    pattern: `${R}/git/tags/:sha`,
    action: READ,
    handler: gitTag,
  },

  {
    method: "GET",
    pattern: `${R}/releases`,
    action: READ,
    handler: async (c) => {
      const { per, page } = paging(c.url);
      const rows = await c.stub.listReleases(
        canWrite(c),
        per + 1,
        (page - 1) * per,
      );
      const shown = await withHtml(
        c,
        rows.slice(0, per).map((r) => releaseOut(c, r)),
      );
      return paged(c.url, [...shown, ...rows.slice(per)], per, page, (r) => r);
    },
  },
  {
    method: "POST",
    pattern: `${R}/releases`,
    action: WRITE,
    handler: createRelease,
  },
  {
    method: "GET",
    pattern: `${R}/releases/latest`,
    action: READ,
    handler: async (c) => {
      const r = await c.stub.getRelease({ latest: true }, false);
      return r !== undefined
        ? json((await withHtml(c, [releaseOut(c, r)]))[0])
        : ghError(404, "Not Found");
    },
  },
  {
    method: "GET",
    pattern: `${R}/releases/tags/*tag`,
    action: READ,
    handler: async (c) => {
      // Ours: writers also find a draft by its tag (its html_url names the tag).
      const r = await c.stub.getRelease({ tag: param(c, "tag") }, canWrite(c));
      return r !== undefined
        ? json((await withHtml(c, [releaseOut(c, r)]))[0])
        : ghError(404, "Not Found");
    },
  },
  // Assets before `releases/:id`, so `releases/assets/…` isn't read as a release id.
  {
    method: "GET",
    pattern: `${R}/releases/assets/:asset`,
    action: READ,
    handler: getAsset,
  },
  {
    method: "PATCH",
    pattern: `${R}/releases/assets/:asset`,
    action: WRITE,
    handler: patchAsset,
  },
  {
    method: "DELETE",
    pattern: `${R}/releases/assets/:asset`,
    action: WRITE,
    handler: deleteAsset,
  },
  {
    method: "PUT",
    pattern: `${R}/releases/assets/:asset/parts/:n`,
    action: WRITE,
    handler: uploadPart,
  },
  {
    method: "POST",
    pattern: `${R}/releases/assets/:asset/complete`,
    action: WRITE,
    handler: completeMultipart,
  },
  {
    method: "GET",
    pattern: `${R}/releases/:id`,
    action: READ,
    handler: getRelease,
  },
  {
    method: "PATCH",
    pattern: `${R}/releases/:id`,
    action: WRITE,
    handler: patchRelease,
  },
  {
    method: "DELETE",
    pattern: `${R}/releases/:id`,
    action: WRITE,
    handler: deleteRelease,
  },
  {
    method: "GET",
    pattern: `${R}/releases/:id/assets`,
    action: READ,
    handler: listAssets,
  },
  {
    method: "POST",
    pattern: `${R}/releases/:id/assets`,
    action: WRITE,
    handler: uploadAsset,
  },
  {
    method: "POST",
    pattern: `${R}/releases/:id/assets/uploads`,
    action: WRITE,
    handler: startMultipart,
  },
];
