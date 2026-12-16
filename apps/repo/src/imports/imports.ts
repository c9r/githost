// The imports aspect's types: a repository's history from a pack or a git bundle of any size,
// uploaded to R2 in parts, then checked by the engine and applied like a push (docs/api/
// repositories.md, "Imports"). api's REST routes call RepoService's /imports with S(api, imports)
// on the caller's seal; RepoService calls this Domain with the same claim.
import type { Accept } from "@githost/lib/claims";
import type { ImportRequest } from "@githost/engine/contract";
import type { ReceiveOutcome } from "../git/git.ts";

/** api's claim for an import, on the caller's seal. */
const API_IMPORTS: Accept = { iss: ["api"], purpose: "imports" };

/** A part's most bytes, and every part's but the last: R2's multipart parts are all one size. */
const PART = 64 << 20;
/** R2 allows 10,000 parts. */
const MAX_PARTS = 10_000;
/** An import's most bytes: as many parts as R2 allows, each of PART. */
const MAX_IMPORT_BYTES = PART * MAX_PARTS;

/** How many parts an import of `size` bytes is uploaded in. */
const partsOf = (size: number): number => Math.ceil(size / PART);

/** Part `n`'s exact length in an import of `size` bytes: PART, or what's left for the last. */
const partLength = (size: number, n: number): number =>
  n < partsOf(size) ? PART : size - (partsOf(size) - 1) * PART;
/**
 * An import not applied by then goes (imports/expire): its upload aborted, or its object deleted,
 * and its reservation released. The Tenant holds a reservation as long (RESERVATION_TTL_MS).
 */
const IMPORT_UPLOAD_MS = 86_400_000;
/** Open imports a repository holds at once (each reserved for its declared size from its start). */
const MAX_OPEN_IMPORTS = 4;
const TOO_MANY_IMPORT_UPDATES =
  "this host accepts at most 5000 ref updates in one import";
/**
 * The rate an import's window is sized for: the engine reads the object from R2, indexes and checks
 * it at no less than this. Its receive lasts as long as its size takes at it, at least 10 minutes,
 * and at most a job grant's 6 hours.
 */
const IMPORT_BYTES_PER_S = 1 << 20;

/** How long an import's receive lasts, for an object of `size` bytes. */
function importWindowMs(size: number): number {
  return Math.min(
    6 * 3_600_000,
    Math.max(600_000, Math.ceil(size / IMPORT_BYTES_PER_S) * 1000),
  );
}
/** How long a part's presigned URL holds, in seconds. */
const PART_URL_SECONDS = 3600;

/** The uploaded object in R2, as EngineEgress reads it back (`<repo>/<id>` is the engine's object). */
const importObject = (repo: string, id: string): string => `${repo}/${id}`;
const importKey = (object: string): string => `tmp/imports/${object}`;

/** An import's id: a UUID. */
const IMPORT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** POST /imports/start's answer. */
interface ImportStarted {
  readonly id: string;
  /** The size it declared, which its parts make exactly. */
  readonly size: number;
  readonly partSize: number;
  /** How many parts: each partSize bytes, the last what's left. */
  readonly parts: number;
  /** Parts can go straight to R2 by presigned URL (R2's S3 credentials are set). */
  readonly direct: boolean;
}

/** POST /imports/:id/url's answer: a presigned PUT of one part. */
interface PartUrl {
  readonly partNumber: number;
  readonly method: "PUT";
  /** The part's exact length: the URL signs it as the PUT's Content-Length. */
  readonly bytes: number;
  readonly url: string;
  readonly expires: string;
}

/** POST /imports/:id/part's answer: where RepoService puts a part it carries. */
interface PartTarget {
  readonly key: string;
  readonly uploadId: string;
  /** The part's exact length. */
  readonly bytes: number;
}

interface UploadedPart {
  readonly partNumber: number;
  readonly etag: string;
}

/** An update as asked; `old` null: the ref's current value. */
interface Asked {
  readonly ref: string;
  readonly old: string | null;
  readonly new: string;
}

/**
 * POST /imports/:id/finish: the parts to complete, the ids the import must provide, and the
 * updates asked (null: the bundle's own refs).
 */
interface ImportFinish {
  readonly parts: readonly UploadedPart[];
  readonly tips: readonly string[];
  readonly asked: readonly Asked[] | null;
}

/** POST /imports/:id/finish's answer: the receive opened, and the engine's call. */
interface ImportFinished {
  readonly receive: string;
  readonly engine: ImportRequest;
}

/**
 * POST /imports/:id/commit: what the engine answered, and the updates asked (null: the bundle's).
 * `asked`'s olds and `current` are the ones finish sent the engine, so a ref applies against the
 * value its checks saw; a ref in neither is read now.
 */
interface ImportCommit {
  readonly receive: string;
  readonly asked: readonly Asked[] | null;
  readonly current: readonly (readonly [string, string])[];
  readonly refs: readonly { readonly ref: string; readonly oid: string }[];
  readonly outcome: ReceiveOutcome;
}

/** One update's result, as the REST answer gives it. */
interface ImportResult {
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  readonly error: string | null;
}

export type {
  Asked,
  ImportCommit,
  ImportFinish,
  ImportFinished,
  ImportResult,
  ImportStarted,
  PartTarget,
  PartUrl,
  UploadedPart,
};
export {
  API_IMPORTS,
  IMPORT_ID,
  IMPORT_UPLOAD_MS,
  importKey,
  importObject,
  MAX_IMPORT_BYTES,
  MAX_PARTS,
  PART,
  PART_URL_SECONDS,
  importWindowMs,
  partLength,
  partsOf,
  MAX_OPEN_IMPORTS,
  TOO_MANY_IMPORT_UPDATES,
};
