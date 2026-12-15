// The git aspect's request bodies, read from what git sent: a body that isn't one is 400 `contract`.
import * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import type { RefsRequest, RepoName } from "../packs/packs.ts";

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

export { isRecord, parseRefsRequest, repoName };
