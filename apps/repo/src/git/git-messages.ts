// The git aspect's request bodies, read from what git sent: a body that isn't one is 400 `contract`.
import * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import type { FetchHead, RefsRequest, RepoName } from "../packs/packs.ts";

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function bool(v: unknown, name: string): boolean {
  return typeof v === "boolean" ? v : contract(name + " must be a boolean");
}

function strings(v: unknown, name: string): string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string")
    ? v
    : contract(name + " must be a list of strings");
}

function protocol(v: unknown): 0 | 2 {
  return v === 0 || v === 2 ? v : contract("protocol must be 0 or 2");
}

function repoName(v: unknown): RepoName {
  if (
    !isRecord(v) ||
    typeof v.owner !== "string" ||
    typeof v.name !== "string" ||
    v.owner === "" ||
    v.name === ""
  )
    return contract("repo must be {owner, name}");
  return { owner: v.owner, name: v.name };
}

function parseRefsRequest(body: unknown): RefsRequest {
  if (!isRecord(body)) return contract("Body must be an object");
  const service = body.service;
  if (service !== "upload-pack" && service !== "receive-pack")
    return contract("service must be upload-pack or receive-pack");
  return {
    repo: repoName(body.repo),
    service,
    protocol: protocol(body.protocol),
    refPrefixes:
      body.refPrefixes === undefined
        ? undefined
        : strings(body.refPrefixes, "refPrefixes"),
    symrefs: bool(body.symrefs, "symrefs"),
    peel: bool(body.peel, "peel"),
    unborn: bool(body.unborn, "unborn"),
  };
}

function count(v: unknown, name: string): number | null {
  if (v === null) return null;
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : contract(name + " must be a count or null");
}

/** A git object id: 40 lowercase hex digits (SHA-1), or 64 (SHA-256). */
function oids(v: unknown, name: string): string[] {
  const list = strings(v, name);
  return list.every((o) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(o))
    ? list
    : contract(name + " must be object ids");
}

function parseFetchHead(body: unknown): FetchHead {
  if (!isRecord(body)) return contract("The head must be an object");
  const filter = body.filter;
  if (filter !== null && typeof filter !== "string")
    return contract("filter must be a string or null");
  return {
    repo: repoName(body.repo),
    protocol: protocol(body.protocol),
    wants: oids(body.wants, "wants"),
    haves: oids(body.haves, "haves"),
    shallow: oids(body.shallow, "shallow"),
    deepen: count(body.deepen, "deepen"),
    deepenSince: count(body.deepenSince, "deepenSince"),
    deepenNot: strings(body.deepenNot, "deepenNot"),
    filter,
    done: bool(body.done, "done"),
    caps: strings(body.caps, "caps"),
  };
}

export { isRecord, parseFetchHead, parseRefsRequest, repoName };
