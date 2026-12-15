// Imports: a repository's history from a pack or a git bundle of any size. The agent
// uploads a pack or a git bundle to R2 in parts of at most 64 MiB, one bounded request each,
// then completes the import: the engine ingests and checks it like a pushed pack, and the ref
// updates go through the usual policy, compare-and-swap and log, attributed to the agent.
//
//   POST /api/repos/<r>/imports                    → {id, partSize, direct}
//   GET  /api/repos/<r>/imports/<id>/parts/<n>     when `direct`: {partNumber, method, url, expires},
//                                                  a presigned URL that takes part n straight
//                                                  into R2 (src/presign.ts); its response's ETag
//                                                  header is the part's etag
//   PUT  /api/repos/<r>/imports/<id>/parts/<n>     part n through the Worker (1-based, ≤ partSize;
//                                                  all but the last exactly partSize)
//                                                  → {partNumber, etag}
//   POST /api/repos/<r>/imports/<id>/complete      {parts: [{partNumber, etag}],
//                                                  updates?: [{ref, old?, new}]}
//        → {results: [{ref, old, new, error}]}. A bundle's own refs are the updates when none
//        are given. `old` defaults to the ref's current value.
//
// Parts go direct whenever the instance has R2's S3 credentials (R2_S3_ENDPOINT, R2_BUCKET,
// R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY), so an import's bytes never pass through a Worker;
// without them they come through PUT, which always works.
//
// Each request makes a fixed number of subrequests; presigning makes none. An upload left incomplete is aborted by the
// R2 lifecycle rule for unfinished uploads (2 days), and a finished one left behind expires under
// the rule for tmp/ (1 day) (docs/selfhost/deploy.md).

import type { R2UploadedPart } from "@cloudflare/workers-types";
import { engineFetch } from "./budget";
import { type Env, json } from "./env";
import { isJsonObject, type Json } from "./json";
import { deletePacks, PART } from "./packstore";
import { pushPolicy, reviewTarget } from "./policy";
import type { Authorized } from "./auth/authorize";
import type { repoStub } from "./env";
import type { Update } from "./repo";
import { validRefName, ZERO_ID } from "./wire";
import { IMPORT_UPLOAD_MS } from "./repo/uploads";
import { directR2, presignPart } from "./presign";
import { pathScopes, protectionOf } from "./auth/can";
import { type PathsOutside, pathRefusal } from "./git";
import { type PushCheck, protectedPush } from "./pulls/push";

/** How long a part's presigned URL holds, in seconds. */
export const PART_URL_SECONDS = 3600;

/** The uploaded object: `tmp/imports/<repo>/<uuid>` in R2. */
export const importKey = (object: string) => `tmp/imports/${object}`;

/**
 * How many imports a repository has open at once. An open import holds an R2 upload of up to
 * 10,000 parts until it completes or its day runs out, so the count is what bounds the storage
 * one writer can hold unfinished.
 */
export const MAX_OPEN_IMPORTS = 4;
export const TOO_MANY_IMPORTS = `a repository has at most ${String(MAX_OPEN_IMPORTS)} imports open`;

/**
 * The most bytes complete's body takes: 10,000 parts and 5,000 updates fit well within it. It's
 * read as it arrives and refused past this, never held whole first.
 */
export const MAX_COMPLETE_BYTES = 2 << 20;

/** `body` as text, or undefined once it passes `max` bytes (read no further). */
async function textAtMost(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<string | undefined> {
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}
/** `<repo>/<uuid>`, as /internal/imports/<object> takes it. */
export const validImportObject = (o: string) =>
  /^[^/]+\/[0-9a-f-]{36}$/.test(o);

/** `repo` is the storage key (`r<id>`), `handle` the name events record. */
type Who = {
  repo: string;
  handle: string;
  auth: Authorized;
  stub: ReturnType<typeof repoStub>;
};

const err = (status: number, error: string) => json({ error }, status);

/**
 * Most ref updates one import applies, as a push (crates/engine MAX_REF_UPDATES): the Repo DO
 * applies them in one transaction, and its CPU limit sets the count.
 */
const MAX_IMPORT_UPDATES = 5_000;
const TOO_MANY_UPDATES = `this host accepts at most ${String(MAX_IMPORT_UPDATES)} ref updates in one import`;
const HEX40 = /^[0-9a-f]{40}$/;

/** Session ids carry the R2 upload id, so parts need no lookup: `<uuid>.<base64url(uploadId)>`. */
function parseId(id: string): { uuid: string; uploadId: string } | null {
  const [, uuid, upload] = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]+)$/.exec(id) ?? [];
  if (uuid === undefined || upload === undefined) return null;
  try {
    return {
      uuid,
      uploadId: atob(upload.replace(/-/g, "+").replace(/_/g, "/")),
    };
  } catch {
    return null;
  }
}
const b64url = (s: string) =>
  btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** An update as asked; `old` undefined: the ref's current value. */
type Asked = { ref: string; old: string | undefined; new: string };

/** `parts` as R2 completes them: [{partNumber, etag}], at least one; undefined when it isn't. */
function uploadedParts(v: Json | undefined): R2UploadedPart[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  const out: R2UploadedPart[] = [];
  for (const p of v) {
    if (!isJsonObject(p)) return undefined;
    const { partNumber, etag } = p;
    if (
      typeof partNumber !== "number" ||
      !Number.isInteger(partNumber) ||
      typeof etag !== "string"
    )
      return undefined;
    // S3 answers a part with its ETag header quoted; R2 completes it unquoted.
    out.push({ partNumber, etag: etag.replace(/^"(.*)"$/, "$1") });
  }
  return out;
}

/** `updates`: [{ref, old?, new}] with 40-hex ids (a null `old` is an absent one); undefined when it isn't. */
function askedUpdates(v: Json): Asked[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Asked[] = [];
  for (const u of v) {
    if (!isJsonObject(u)) return undefined;
    const { ref, old } = u;
    const to = u.new;
    if (typeof ref !== "string" || typeof to !== "string" || !HEX40.test(to))
      return undefined;
    if (old === undefined || old === null)
      out.push({ ref, old: undefined, new: to });
    else if (typeof old === "string" && HEX40.test(old))
      out.push({ ref, old, new: to });
    else return undefined;
  }
  return out;
}

/** The engine's answer to an import: an error alone (it refused, or failed), or the checked pack. */
type Checked =
  | { error: string }
  | {
      error: null;
      stored: boolean;
      objects: number;
      bytes: number;
      duplicates: number;
      tips: { oid: string; kind: string; peeled: string | null }[];
      commits: string[];
      refs: { ref: string; oid: string }[];
      /** crates/engine/src/cut.rs; absent: not proved. */
      cut?: { bottom: string[]; heads: string[] } | undefined;
      /** Per update (not creations or deletions): force push? merge commits? (pulls/push.ts) */
      protected?: PushCheck[] | undefined;
      /** Path grants: per checked branch, what it introduces outside the scopes sent. */
      paths_outside?: PathsOutside[] | undefined;
    };

export async function importRoutes(
  req: Request,
  env: Env,
  who: Who,
  rest: string[],
): Promise<Response> {
  // A trailing slash leaves an empty segment: the same as none.
  const [id, what, n] = rest.map((x) => (x === "" ? undefined : x));
  if (id === undefined && req.method === "POST") {
    const uuid = crypto.randomUUID();
    const key = importKey(`${who.repo}/${uuid}`);
    const up = await env.packs.createMultipartUpload(key);
    // The repository owns it until complete; past IMPORT_UPLOAD_MS it's aborted (repo/uploads.ts).
    const owned = await who.stub.ownUploadAtMost(
      key,
      up.uploadId,
      Date.now() + IMPORT_UPLOAD_MS,
      importKey(`${who.repo}/`),
      MAX_OPEN_IMPORTS,
    );
    if (!owned) {
      await up.abort().catch(() => {});
      return err(409, TOO_MANY_IMPORTS);
    }
    return json(
      {
        id: `${uuid}.${b64url(up.uploadId)}`,
        partSize: PART,
        direct: directR2(env) !== undefined,
      },
      201,
    );
  }
  const s = id === undefined ? null : parseId(id);
  if (s === null) return err(404, "unknown import");
  const key = importKey(`${who.repo}/${s.uuid}`);
  const upload = env.packs.resumeMultipartUpload(key, s.uploadId);

  const part = Number(n);
  const partOk = Number.isInteger(part) && part >= 1 && part <= 10000;

  if (what === "parts" && n !== undefined && req.method === "GET") {
    if (!partOk) return err(400, "part number must be 1..10000");
    const r2 = directR2(env);
    if (r2 === undefined)
      return err(404, "this host takes parts through PUT on this path");
    const at = new Date();
    const url = await presignPart(
      r2,
      key,
      s.uploadId,
      part,
      at,
      PART_URL_SECONDS,
    );
    return json({
      partNumber: part,
      method: "PUT",
      url,
      expires: new Date(at.getTime() + PART_URL_SECONDS * 1000).toISOString(),
    });
  }

  if (what === "parts" && n !== undefined && req.method === "PUT") {
    const len = Number(req.headers.get("content-length"));
    if (!partOk) return err(400, "part number must be 1..10000");
    if (req.body === null || !(len > 0 && len <= PART))
      return err(
        411,
        `a part of 1..${PART} bytes with a Content-Length is required`,
      );
    const p = await upload.uploadPart(part, req.body);
    return json({ partNumber: p.partNumber, etag: p.etag });
  }

  if (what === "complete" && n === undefined && req.method === "POST") {
    const declared = Number(req.headers.get("content-length") ?? 0);
    const text =
      declared > MAX_COMPLETE_BYTES
        ? undefined
        : await textAtMost(req.body, MAX_COMPLETE_BYTES);
    if (text === undefined)
      return err(
        413,
        `complete's body is at most ${String(MAX_COMPLETE_BYTES)} bytes`,
      );
    let body: Json;
    try {
      body = await new Response(text).json<Json>();
    } catch {
      return err(400, "JSON body required");
    }
    const fields = isJsonObject(body) ? body : {};
    const parts = uploadedParts(fields.parts);
    if (parts === undefined)
      return err(400, "parts must be [{partNumber, etag}]");
    let asked: Asked[] | undefined;
    if (fields.updates !== undefined) {
      asked = askedUpdates(fields.updates);
      if (asked === undefined)
        return err(400, "updates must be [{ref, old?, new}] with 40-hex ids");
      if (asked.length > MAX_IMPORT_UPDATES) return err(413, TOO_MANY_UPDATES);
    }
    await upload.complete(parts);
    await who.stub.uploadEnded(s.uploadId);

    const state = await who.stub.state();
    const current = new Map(state.refs.map((r) => [r.name, r.oid]));
    // The checks a push gets that need the objects, asked of the engine the same way
    // (git.ts): force pushes and merges on protected refs, and a path-limited writer's scopes.
    const policy = who.auth.policy;
    const scopes = policy !== null ? pathScopes(who.auth.subject, policy) : [];
    const headOid = state.head !== null ? current.get(state.head) : undefined;
    const packKey = `${who.repo}/${Date.now()}-${crypto.randomUUID()}.pack`;
    const res = await engineFetch(
      env,
      `${env.ENGINE_URL}/repos/${who.repo}/import`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          object: `${who.repo}/${s.uuid}`,
          key: packKey,
          packs: state.packs,
          tips: (asked ?? []).map((u) => u.new),
          ...(asked !== undefined
            ? {
                updates: asked.map((u) => [
                  u.ref,
                  u.old ?? current.get(u.ref) ?? ZERO_ID,
                  u.new,
                ]),
              }
            : {
                // A bundle's own refs are known only to the engine: the current values it may
                // need, every ref's for a path-limited writer, else the protected ones'.
                current: state.refs
                  .filter(
                    (r) =>
                      scopes.length > 0 ||
                      (policy !== null &&
                        protectionOf(policy, r.name) !== null),
                  )
                  .map((r) => [r.name, r.oid]),
              }),
          ...(scopes.length > 0
            ? {
                paths: encodeURIComponent(
                  JSON.stringify({ s: scopes.map((x) => x.paths) }),
                ),
              }
            : {}),
          ...(state.head !== null && headOid !== undefined
            ? { head: `${state.head} ${headOid}` }
            : {}),
        }),
      },
    );
    const checked = await res.json<Checked>();
    const dropUpload = () => env.packs.delete(key).catch(() => {});
    if (checked.error !== null) {
      await dropUpload();
      return err(422, `import rejected: ${checked.error}`);
    }

    const protectedChecks = new Map(
      (checked.protected ?? []).map((x) => [x.ref, x]),
    );
    const pathChecks = new Map(
      (checked.paths_outside ?? []).map((x) => [x.ref, x]),
    );
    const tipInfo = new Map(checked.tips.map((t) => [t.oid, t]));
    const requested: Asked[] =
      asked ??
      checked.refs.map((r) => ({ ref: r.ref, old: undefined, new: r.oid }));
    const wanted = requested.map((u) => ({
      ref: u.ref,
      old: u.old ?? current.get(u.ref) ?? ZERO_ID,
      new: u.new,
    }));
    const errors = new Map<string, string>();
    const seen = new Set<string>();
    for (const u of wanted) {
      let e: string | null = null;
      if (!validRefName(u.ref)) e = "funny refname";
      else if (reviewTarget(u.ref) !== null)
        e = "imports update refs directly; push to refs/for/* for review";
      else if (
        u.ref.startsWith("refs/heads/") &&
        tipInfo.get(u.new)?.kind !== "commit"
      )
        e = "branch must point to a commit";
      else if (seen.has(u.ref)) e = "duplicate ref";
      else {
        e = pushPolicy(u, who.auth, tipInfo.get(u.new)?.kind);
        const rule =
          e === null && policy !== null ? protectionOf(policy, u.ref) : null;
        if (rule !== null)
          e = protectedPush(u, rule, protectedChecks.get(u.ref));
        if (
          e === null &&
          scopes.length > 0 &&
          u.ref.startsWith("refs/heads/") &&
          u.new !== ZERO_ID
        )
          e = pathRefusal(scopes, pathChecks.get(u.ref));
      }
      seen.add(u.ref);
      if (e !== null) errors.set(u.ref, e);
    }
    if (wanted.length === 0)
      errors.set(
        "",
        "nothing to update: give updates, or upload a bundle with refs",
      );
    // A bundle's own refs past the cap (the engine refuses them too): none applies.
    if (wanted.length > MAX_IMPORT_UPDATES)
      for (const u of wanted) errors.set(u.ref, TOO_MANY_UPDATES);

    const pack = checked.stored
      ? {
          key: packKey,
          objects: checked.objects,
          bytes: checked.bytes,
          duplicates: checked.duplicates,
          agent: who.auth.actor.name,
          known: state.packs,
          commits: checked.commits,
          ...(checked.cut !== undefined ? { cut: checked.cut } : {}),
        }
      : undefined;
    let results: { ref: string; error: string | null }[];
    if (errors.size > 0) {
      results = wanted.map((u) => ({
        ref: u.ref,
        error: errors.get(u.ref) ?? "import refused",
      }));
    } else {
      const updates: Update[] = wanted.map((u) => ({
        ...u,
        peeled: tipInfo.get(u.new)?.peeled ?? null,
      }));
      const actor = { repo: who.handle, ...who.auth.actor };
      results = await who.stub.update(actor, updates, true, pack);
    }
    const kept = pack !== undefined && results.some((r) => r.error === null);
    // The engine adopts its staged pack once a live pack list names it (or sweeps it by age).
    if (pack !== undefined && !kept)
      await deletePacks(env, [packKey]).catch(() => {});
    await dropUpload();
    const out = wanted.map((u, i) => ({
      ref: u.ref,
      old: u.old,
      new: u.new,
      error: results[i]?.error ?? null,
    }));
    return json(
      { results: out },
      out.every((r) => r.error === null) ? 200 : 409,
    );
  }
  return err(404, "not found");
}
