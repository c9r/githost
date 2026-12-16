// The imports aspect's routes in RepoDomain, under `/imports/` (ASPECT_ROUTES): what RepoService
// forwards for api's imports, with S(api, imports) on the caller's seal (imports-ops.ts).
//
// - `POST /imports/start` {size} → ImportStarted
// - `POST /imports/:id/url` {n} → PartUrl
// - `POST /imports/:id/part` {n} → PartTarget
// - `POST /imports/:id/finish` ImportFinish → ImportFinished
// - `POST /imports/:id/commit` ImportCommit → {results, unpack}
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { isRecord, parseOutcome } from "../git/git-messages.ts";
import type * as Repo from "../repo/repo.ts";
import * as ImportsOps from "./imports-ops.ts";
import {
  IMPORT_ID,
  MAX_PARTS,
  type Asked,
  type ImportCommit,
  type ImportFinish,
  type UploadedPart,
} from "./imports.ts";

const OID = /^[0-9a-f]{40}$/;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return contract("Body is not JSON");
  }
}

function partNumber(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_PARTS)
    return contract(`part number must be 1..${String(MAX_PARTS)}`);
  return v;
}

function parts(v: unknown): UploadedPart[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_PARTS)
    return contract("parts must be [{partNumber, etag}]");
  return v.map((p: unknown): UploadedPart => {
    if (!isRecord(p) || typeof p.etag !== "string")
      return contract("parts must be [{partNumber, etag}]");
    return { partNumber: partNumber(p.partNumber), etag: p.etag };
  });
}

function oids(v: unknown, name: string): string[] {
  if (!Array.isArray(v)) return contract(`${name} must be ids`);
  return v.map((o: unknown) =>
    typeof o === "string" && OID.test(o) ? o : contract(`${name} must be ids`),
  );
}

function asked(v: unknown): Asked[] | null {
  if (v === null) return null;
  if (!Array.isArray(v)) return contract("asked must be updates or null");
  return v.map((u: unknown): Asked => {
    if (
      !isRecord(u) ||
      typeof u.ref !== "string" ||
      typeof u.new !== "string" ||
      !OID.test(u.new) ||
      !(u.old === null || (typeof u.old === "string" && OID.test(u.old)))
    )
      return contract("updates must be [{ref, old?, new}] with 40-hex ids");
    return { ref: u.ref, old: u.old, new: u.new };
  });
}

function pairs(v: unknown): [string, string][] {
  if (!Array.isArray(v)) return contract("current must be [[ref, oid]]");
  return v.map((p: unknown): [string, string] => {
    const ref: unknown = Array.isArray(p) ? p[0] : undefined;
    const oid: unknown = Array.isArray(p) ? p[1] : undefined;
    return Array.isArray(p) &&
      p.length === 2 &&
      typeof ref === "string" &&
      typeof oid === "string" &&
      OID.test(oid)
      ? [ref, oid]
      : contract("current must be [[ref, oid]]");
  });
}

function parseFinish(body: unknown): ImportFinish {
  if (!isRecord(body)) return contract("Body must be an object");
  return {
    parts: parts(body.parts),
    tips: oids(body.tips, "tips"),
    asked: asked(body.asked ?? null),
  };
}

function parseCommit(body: unknown): ImportCommit {
  if (!isRecord(body) || typeof body.receive !== "string")
    return contract("Body must be an object with its receive");
  if (!Array.isArray(body.refs)) return contract("refs must be a list");
  return {
    receive: body.receive,
    asked: asked(body.asked),
    current: pairs(body.current ?? []),
    refs: body.refs.map((r: unknown) =>
      isRecord(r) &&
      typeof r.ref === "string" &&
      typeof r.oid === "string" &&
      OID.test(r.oid)
        ? { ref: r.ref, oid: r.oid }
        : contract("refs must be [{ref, oid}]"),
    ),
    outcome: parseOutcome(body.outcome),
  };
}

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

async function routeImports(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  if (routing.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  const [segment, rest] = nextPathSegment(routing.path);
  const first = segment ?? "";
  if (first === "start" && isPathEnd(rest)) {
    const body = await readJson(routing.request);
    const size = isRecord(body) ? body.size : undefined;
    if (typeof size !== "number") return contract("size must be a number");
    return json(await ImportsOps.start(access, size));
  }
  const [action, end] = nextPathSegment(rest);
  if (!IMPORT_ID.test(first) || !isPathEnd(end)) return notFound();
  switch (action) {
    case "url": {
      const body = await readJson(routing.request);
      const n = partNumber(isRecord(body) ? body.n : undefined);
      return json(await ImportsOps.partUrl(access, first, n));
    }
    case "part": {
      const body = await readJson(routing.request);
      const n = partNumber(isRecord(body) ? body.n : undefined);
      return json(await ImportsOps.partTarget(access, first, n));
    }
    case "finish":
      return json(
        await ImportsOps.finish(
          access,
          first,
          parseFinish(await readJson(routing.request)),
        ),
      );
    case "commit":
      return json(
        await ImportsOps.commit(
          access,
          first,
          parseCommit(await readJson(routing.request)),
        ),
      );
    default:
      return notFound();
  }
}

export { asked as parseAsked, parts as parseParts, routeImports };
