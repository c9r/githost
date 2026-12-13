// Imports: history too large for one push (a request carries at most 100 MB). The agent
// uploads a pack or a git bundle to R2 in parts of at most 64 MiB, one bounded request each,
// then completes the import: the engine ingests and checks it like a pushed pack, and the ref
// updates go through the usual policy, compare-and-swap and log, attributed to the agent.
//
//   POST /api/repos/<r>/imports                    → {id, partSize}
//   PUT  /api/repos/<r>/imports/<id>/parts/<n>     part n (1-based, ≤ partSize; all but the last
//                                                  exactly partSize) → {partNumber, etag}
//   POST /api/repos/<r>/imports/<id>/complete      {parts: [{partNumber, etag}],
//                                                  updates?: [{ref, old?, new}]}
//        → {results: [{ref, old, new, error}]}. A bundle's own refs are the updates when none
//        are given. `old` defaults to the ref's current value.
//
// Each request makes a fixed number of subrequests. Uploads left incomplete expire under the
// R2 lifecycle rule for tmp/ (docs/selfhost/deploy.md).

import { engineFetch } from "./budget";
import { type Env, json } from "./env";
import { deletePacks, PART } from "./packstore";
import { pushPolicy, reviewTarget } from "./policy";
import type { Authorized } from "./auth/authorize";
import type { repoStub } from "./env";
import type { Update } from "./repo";
import { validRefName, ZERO_ID } from "./wire";

/** The uploaded object: `tmp/imports/<repo>/<uuid>` in R2. */
export const importKey = (object: string) => `tmp/imports/${object}`;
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

export async function importRoutes(
  req: Request,
  env: Env,
  who: Who,
  rest: string[],
): Promise<Response> {
  const [id, what, n] = rest;
  if (!id && req.method === "POST") {
    const uuid = crypto.randomUUID();
    const up = await env.PACKS.createMultipartUpload(
      importKey(`${who.repo}/${uuid}`),
    );
    return json({ id: `${uuid}.${b64url(up.uploadId)}`, partSize: PART }, 201);
  }
  const s = id ? parseId(id) : null;
  if (!s) return err(404, "unknown import");
  const key = importKey(`${who.repo}/${s.uuid}`);
  const upload = env.PACKS.resumeMultipartUpload(key, s.uploadId);

  if (what === "parts" && n && req.method === "PUT") {
    const part = Number(n);
    const len = Number(req.headers.get("content-length"));
    if (!Number.isInteger(part) || part < 1 || part > 10000)
      return err(400, "part number must be 1..10000");
    if (!req.body || !(len > 0 && len <= PART))
      return err(
        411,
        `a part of 1..${PART} bytes with a Content-Length is required`,
      );
    const p = await upload.uploadPart(part, req.body);
    return json({ partNumber: p.partNumber, etag: p.etag });
  }

  if (what === "complete" && !n && req.method === "POST") {
    let body: { parts?: unknown; updates?: unknown };
    try {
      body = await req.json();
    } catch {
      return err(400, "JSON body required");
    }
    const parts = body.parts;
    if (
      !Array.isArray(parts) ||
      !parts.length ||
      !parts.every(
        (p) => Number.isInteger(p?.partNumber) && typeof p?.etag === "string",
      )
    )
      return err(400, "parts must be [{partNumber, etag}]");
    const asked = body.updates;
    if (
      asked !== undefined &&
      !(
        Array.isArray(asked) &&
        asked.every(
          (u) => typeof u?.ref === "string" && HEX40.test(u?.new ?? ""),
        )
      )
    )
      return err(400, "updates must be [{ref, old?, new}] with 40-hex ids");
    await upload.complete(parts as R2UploadedPart[]);

    const state = await who.stub.state();
    const packKey = `${who.repo}/${Date.now()}-${crypto.randomUUID()}.pack`;
    const res = await engineFetch(
      env,
      `${env.ENGINE_URL}/repos/${who.repo}/import`,
      {
        method: "POST",
        headers: {
          "x-githost-secret": env.INTERNAL_SECRET ?? "",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          object: `${who.repo}/${s.uuid}`,
          key: packKey,
          packs: state.packs,
          tips: ((asked as { new: string }[] | undefined) ?? []).map(
            (u) => u.new,
          ),
        }),
      },
    );
    const checked = (await res.json()) as {
      error: string | null;
      stored: boolean;
      objects: number;
      bytes: number;
      duplicates?: number;
      tips: { oid: string; kind: string; peeled: string | null }[];
      commits?: string[];
      refs: { ref: string; oid: string }[];
    };
    const dropUpload = () => env.PACKS.delete(key).catch(() => {});
    if (checked.error) {
      await dropUpload();
      return err(422, `import rejected: ${checked.error}`);
    }

    const current = new Map(state.refs.map((r) => [r.name, r.oid]));
    const tipInfo = new Map(checked.tips.map((t) => [t.oid, t]));
    type Asked = { ref: string; old?: string; new: string };
    const requested: Asked[] =
      (asked as Asked[] | undefined) ??
      checked.refs.map((r) => ({ ref: r.ref, new: r.oid }));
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
      else if (reviewTarget(u.ref))
        e = "imports update refs directly; push to refs/for/* for review";
      else if (
        u.ref.startsWith("refs/heads/") &&
        tipInfo.get(u.new)?.kind !== "commit"
      )
        e = "branch must point to a commit";
      else if (seen.has(u.ref)) e = "duplicate ref";
      else e = pushPolicy(u, who.auth, tipInfo.get(u.new)?.kind);
      seen.add(u.ref);
      if (e) errors.set(u.ref, e);
    }
    if (!wanted.length)
      errors.set(
        "",
        "nothing to update: give updates, or upload a bundle with refs",
      );

    const pack = checked.stored
      ? {
          key: packKey,
          objects: checked.objects,
          bytes: checked.bytes,
          duplicates: checked.duplicates ?? 1,
          agent: who.auth.actor.name,
          known: state.packs,
          commits: checked.commits ?? [],
        }
      : undefined;
    let results: { ref: string; error: string | null }[];
    if (errors.size) {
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
    const kept = !!pack && results.some((r) => !r.error);
    // The engine adopts its staged pack once a live pack list names it (or sweeps it by age).
    if (pack && !kept) await deletePacks(env, [packKey]).catch(() => {});
    await dropUpload();
    const out = wanted.map((u, i) => ({
      ref: u.ref,
      old: u.old,
      new: u.new,
      error: results[i]?.error ?? null,
    }));
    return json({ results: out }, out.every((r) => !r.error) ? 200 : 409);
  }
  return err(404, "not found");
}
