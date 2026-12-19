// RepoService's artifact routes (backend-service): the upload, on the running job's claims,
// and an artifact's ZIP, on the reader's. The bytes go between the caller and R2 (the packs bucket)
// here, as one multipart upload per artifact, never through the Repo object, which holds the rows
// and decides (ci-artifacts-ops.ts). Each request makes a fixed number of calls:
//
//   POST /ci/:repoId/running/:jobId/artifacts                       3: the Repo's reserve,
//        R2's createMultipartUpload, the Repo noting its id (R2's abort too, if that fails)
//   PUT  …/artifacts/:artifactId/parts/:n   (x-githost-upload-id; ≤ ARTIFACT_PART)  2: the Repo's
//        check of the upload, R2's uploadPart
//   POST …/artifacts/:artifactId/complete {uploadId, parts}                         3: the Repo's check,
//        R2's complete, the Repo's complete at the size R2 stored
//   POST …/artifacts/:artifactId/abort {uploadId}                                   3: check, abort, failed
//   GET  /ci/:repoId/running/:jobId/runs/:runId/artifacts                         1: the Repo's list
//   GET  /ci/:repoId/running/:jobId/artifacts/:artifactId/zip                     2: as below, the
//        runner's own run's only
//   GET  /ci/:repoId/artifacts/:artifactId/zip                                      2: the Repo's plan,
//        R2's get, streamed
//   GET  /ci/:repoId/jobs/:jobId/summary                                            2: the Repo's plan,
//        R2's get
//   PUT  /ci/:repoId/running/:jobId/summary   (≤ MAX_SUMMARY)            2: the Repo's
//        check and note, R2's put
import type { R2UploadedPart } from "@cloudflare/workers-types";
import { reads, reposByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import {
  ARTIFACT_PART,
  MAX_ARTIFACT_PARTS,
  MAX_SUMMARY,
} from "./ci-artifacts-ops.ts";
import * as CiClient from "./ci-client.ts";
import { jobPath } from "./ci-path.ts";

/** The most a complete or abort body or a start's JSON is: a full parts list fits. */
const MAX_JSON = 1024 * 1024;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const invalid = (message: string): never => {
  throw new HttpError({ status: 400, type: "invalid", message });
};

const json = (v: unknown, status = 200): Response =>
  new Response(JSON.stringify(v), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** Where an artifact request goes, parsed from its path below `/ci`. */
type ArtifactAt =
  | {
      readonly kind: "start";
      readonly repoId: number;
      readonly jobId: number;
    }
  | {
      readonly kind: "summary";
      readonly repoId: number;
      readonly jobId: number;
    }
  | {
      readonly kind: "part" | "complete" | "abort";
      readonly repoId: number;
      readonly jobId: number;
      readonly artifactId: number;
      readonly part: number;
    }
  | {
      readonly kind: "zip";
      readonly repoId: number;
      readonly artifactId: number;
      /** The job whose own download it is, on its claims; null: a reader's. */
      readonly jobId: number | null;
    }
  | {
      readonly kind: "runs";
      readonly repoId: number;
      readonly jobId: number;
      readonly runId: number;
    }
  | {
      readonly kind: "read-summary";
      readonly repoId: number;
      readonly jobId: number;
    };

const ID = "([1-9]\\d{0,15})";

/** An artifact route's path below `/ci`, or undefined for any other. */
function artifactAt(path: string): ArtifactAt | undefined {
  const zip = new RegExp("^/" + ID + "/artifacts/" + ID + "/zip$").exec(path);
  if (zip !== null)
    return {
      kind: "zip",
      repoId: Number(zip[1]),
      artifactId: Number(zip[2]),
      jobId: null,
    };
  const read = new RegExp("^/" + ID + "/jobs/" + ID + "/summary$").exec(path);
  if (read !== null)
    return {
      kind: "read-summary",
      repoId: Number(read[1]),
      jobId: Number(read[2]),
    };
  const at = jobPath(path);
  if (at === undefined) return undefined;
  const base = { repoId: at.repoId, jobId: at.jobId };
  if (at.rest === "/summary") return { kind: "summary", ...base };
  // download-artifact's: what its run's jobs kept, and one of them.
  const run = new RegExp(
    "^/(?:runs/" + ID + "/artifacts|artifacts/" + ID + "/zip)$",
  ).exec(at.rest);
  if (run !== null)
    return run[1] !== undefined
      ? { kind: "runs", ...base, runId: Number(run[1]) }
      : { kind: "zip", ...base, artifactId: Number(run[2]) };
  const m = new RegExp(
    "^/artifacts(?:/" + ID + "/(?:parts/(\\d{1,6})|(complete)|(abort)))?$",
  ).exec(at.rest);
  if (m === null) return undefined;
  if (m[1] === undefined) return { kind: "start", ...base };
  const kind =
    m[2] !== undefined ? "part" : m[3] !== undefined ? "complete" : "abort";
  return { kind, ...base, artifactId: Number(m[1]), part: Number(m[2] ?? 0) };
}

/** The request's bearer token: the running job's claims or the reader's, which the Repo checks. */
function tokenOf(request: Request): string | undefined {
  return /^Bearer (\S+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
}

/** A small JSON object body, else 400 (413 past MAX_JSON). */
async function smallJson(request: Request): Promise<object> {
  const length = Number(request.headers.get("content-length") ?? NaN);
  if (length > MAX_JSON)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "body too large",
    });
  const text = await request.text();
  if (text.length > MAX_JSON)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "body too large",
    });
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return invalid("body must be a JSON object");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return invalid("body must be a JSON object");
  return v;
}

/** The body's `uploadId`, else 400. */
function uploadIdOf(body: object): string {
  const id: unknown = Reflect.get(body, "uploadId");
  return typeof id === "string" && id !== ""
    ? id
    : invalid("uploadId is required");
}

/** The completion's parts, [{partNumber, etag}] of 1..MAX_ARTIFACT_PARTS, else 400. */
function partsOf(body: object): R2UploadedPart[] {
  const raw: unknown = Reflect.get(body, "parts");
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > MAX_ARTIFACT_PARTS
  )
    return invalid("parts must be [{partNumber, etag}]");
  const items: unknown[] = raw;
  return items.map((p): R2UploadedPart => {
    const partNumber: unknown =
      typeof p === "object" && p !== null
        ? Reflect.get(p, "partNumber")
        : undefined;
    const etag: unknown =
      typeof p === "object" && p !== null ? Reflect.get(p, "etag") : undefined;
    if (
      typeof partNumber !== "number" ||
      !Number.isInteger(partNumber) ||
      typeof etag !== "string"
    )
      return invalid("parts must be [{partNumber, etag}]");
    return { partNumber, etag };
  });
}

/** `/ci/…/artifacts…` in repo's service scope; undefined for a path that isn't an artifact's. */
async function routeArtifactsService(
  routing: Routing<Env>,
): Promise<Response | undefined> {
  const at = artifactAt(routing.path);
  if (at === undefined) return undefined;
  const { env, request } = routing;
  const method =
    at.kind === "zip" || at.kind === "runs" || at.kind === "read-summary"
      ? "GET"
      : at.kind === "part" || at.kind === "summary"
        ? "PUT"
        : "POST";
  if (request.method !== method)
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  const access = { RepoDomain: env.RepoDomain, token: tokenOf(request) };

  if (at.kind === "runs")
    return json(
      await CiClient.runnerArtifacts(access, at.repoId, at.jobId, at.runId),
    );

  if (at.kind === "read-summary") {
    const plan = await CiClient.summaryPlan(access, at.repoId, at.jobId);
    const obj = await env.packs.get(plan.key);
    // Noted before its bytes are put: for that moment, as if it wrote none yet.
    if (obj === null) return notFound();
    return new Response(obj.body, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Length": String(obj.size),
        "Cache-Control": "private, no-store",
      },
    });
  }

  if (at.kind === "zip") {
    const plan =
      at.jobId === null
        ? await CiClient.artifactZip(access, at.repoId, at.artifactId)
        : await CiClient.runnerArtifactZip(
            access,
            at.repoId,
            at.jobId,
            at.artifactId,
          );
    const obj = await env.packs.get(plan.key);
    if (obj === null)
      throw new HttpError({
        status: 410,
        type: "expired",
        message: "Artifact has expired",
      });
    return new Response(obj.body, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Length": String(obj.size),
        "Content-Disposition":
          "attachment; filename=" + JSON.stringify(plan.name + ".zip"),
        "Cache-Control": "private, no-store",
      },
    });
  }
  if (access.token === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "The runner's claims are required",
    });

  if (at.kind === "summary") {
    const length = request.headers.get("content-length");
    const bytes =
      length !== null && /^\d{1,16}$/.test(length) ? Number(length) : NaN;
    if (!Number.isSafeInteger(bytes))
      throw new HttpError({
        status: 411,
        type: "length-required",
        message: "a summary needs a content-length",
      });
    if (bytes > MAX_SUMMARY)
      throw new HttpError({
        status: 413,
        type: "too-large",
        message:
          "a summary is at most " +
          String(MAX_SUMMARY) +
          " bytes; truncate it with a line saying so",
      });
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.byteLength !== bytes)
      return invalid("the summary isn't its Content-Length");
    const noted = await CiClient.summaryPut(access, at.repoId, at.jobId, bytes);
    await env.packs.put(noted.key, body, {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
    });
    return new Response(null, { status: 201 });
  }

  if (at.kind === "start") {
    const body = await smallJson(request);
    const start = await CiClient.startArtifact(access, at.repoId, at.jobId, {
      name: String(Reflect.get(body, "name") ?? ""),
      bytes: Number(Reflect.get(body, "size")),
      digest:
        typeof Reflect.get(body, "digest") === "string"
          ? String(Reflect.get(body, "digest"))
          : null,
      retentionDays: ((): number | undefined => {
        const d: unknown = Reflect.get(body, "retentionDays");
        return typeof d === "number" ? d : undefined;
      })(),
      overwrite: Reflect.get(body, "overwrite") === true,
    });
    const up = await env.packs.createMultipartUpload(start.key, {
      httpMetadata: { contentType: "application/zip" },
    });
    try {
      await CiClient.artifactUploadStarted(
        access,
        at.repoId,
        at.jobId,
        start.artifactId,
        up.uploadId,
      );
    } catch (error) {
      await env.packs
        .resumeMultipartUpload(start.key, up.uploadId)
        .abort()
        .catch(() => undefined);
      throw error;
    }
    // Where a person finds it, as GitHub's upload-artifact prints it: the run page's artifact link,
    // by the repository's name now (the directory, 1). Empty for one the directory doesn't list: the
    // runner reads a string (crates/runner gateway.rs ArtifactCreated), and the upload goes on.
    const named = (await reposByIds(reads(env.directory), [at.repoId])).get(
      at.repoId,
    );
    return json(
      {
        artifactId: start.artifactId,
        uploadId: up.uploadId,
        partSize: start.partSize,
        url:
          named === undefined
            ? ""
            : env.PUBLIC_ORIGIN.replace(/\/+$/, "") +
              "/" +
              encodeURIComponent(named.owner) +
              "/" +
              encodeURIComponent(named.name) +
              "/actions/runs/" +
              String(start.runId) +
              "/artifacts/" +
              String(start.artifactId),
        expiresAt: new Date(start.expiresAt).toISOString(),
      },
      201,
    );
  }

  if (at.kind === "part") {
    const uploadId = request.headers.get("x-githost-upload-id");
    if (uploadId === null || uploadId === "")
      return invalid("x-githost-upload-id is required");
    if (at.part < 1 || at.part > MAX_ARTIFACT_PARTS)
      return invalid("part number must be 1.." + String(MAX_ARTIFACT_PARTS));
    const length = request.headers.get("content-length");
    const bytes =
      length !== null && /^\d{1,16}$/.test(length) ? Number(length) : NaN;
    if (request.body === null || !(bytes > 0))
      throw new HttpError({
        status: 411,
        type: "length-required",
        message: "a part needs a content-length",
      });
    if (bytes > ARTIFACT_PART)
      throw new HttpError({
        status: 413,
        type: "too-large",
        message: "a part is at most " + String(ARTIFACT_PART) + " bytes",
      });
    const up = await CiClient.artifactUpload(
      access,
      at.repoId,
      at.jobId,
      at.artifactId,
      uploadId,
    );
    const { readable, writable } = new FixedLengthStream(bytes);
    const piped = request.body.pipeTo(writable).catch(() => undefined);
    const part = await env.packs
      .resumeMultipartUpload(up.key, up.uploadId)
      .uploadPart(at.part, readable);
    await piped;
    return json({ partNumber: part.partNumber, etag: part.etag });
  }

  const body = await smallJson(request);
  const uploadId = uploadIdOf(body);
  const parts = at.kind === "complete" ? partsOf(body) : [];
  const up = await CiClient.artifactUpload(
    access,
    at.repoId,
    at.jobId,
    at.artifactId,
    uploadId,
  );
  const upload = env.packs.resumeMultipartUpload(up.key, up.uploadId);
  if (at.kind === "abort") {
    await upload.abort().catch(() => undefined);
    await CiClient.abortArtifact(
      access,
      at.repoId,
      at.jobId,
      at.artifactId,
      uploadId,
    );
    return new Response(null, { status: 204 });
  }
  const obj = await upload.complete(parts);
  return json(
    await CiClient.completeArtifact(
      access,
      at.repoId,
      at.jobId,
      at.artifactId,
      {
        uploadId,
        size: obj.size,
      },
    ),
  );
}

export { routeArtifactsService };
