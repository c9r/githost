// What the engine asks about the saved keys of an agent whose container it runs, on its `key` claim for
// that agent, with aud [api, repo]:
//
//   GET /api/runner/keys?repo=<id>   as the container starts: which of that repository's keys the agent may
//     use now, each for a stand-in → the repository's keys object (1): Keys.HeldAnswer. Never a value, and
//     never leave to use one: each use is asked again.
//   POST /api/runner/keys/use   Keys.UseBody, on every request that would carry a key
//     → the keys object of the repository the key's id names (1), on the same claim: Keys.UseAnswer.
//
// The engine has no binding to repo, so it asks here as its Containers do. api opens the claim only to
// refuse a stranger before any call; the keys object opens it again and decides.
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as KeyPlace from "@githost/lib/key-place";
import type * as Keys from "@githost/repo/keys";
import * as KeysClient from "@githost/repo/keys-client";
import type { Bindings } from "../cloudflare.ts";

/** A question's most bytes: a request's path and where its headers had the stand-in. */
const MAX_QUESTION = 64 * 1024;

async function questionOf(request: Request): Promise<Keys.UseBody> {
  const text = await request.text();
  if (text.length > MAX_QUESTION)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "A question about a key is at most 64 KiB",
    });
  try {
    // Only `key` is read here: the keys object checks the whole.
    return JSON.parse(text) as Keys.UseBody;
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "The body is not JSON",
    });
  }
}

interface KeyCall {
  readonly env: Bindings;
  readonly request: Request;
}

/** The caller is the engine, for an agent; the claim's own text, to pass on. Nobody else gets past. */
async function engineClaim({ env, request }: KeyCall): Promise<string> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "api" });
  requireService(opened, { iss: ["engine"], purpose: "key" });
  return (request.headers.get("authorization") ?? "").slice("Bearer ".length);
}

const answered = (answer: Keys.HeldAnswer | Keys.UseAnswer): Response =>
  new Response(JSON.stringify(answer), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });

async function getKeys(call: KeyCall): Promise<Response> {
  const token = await engineClaim(call);
  const repo = new URL(call.request.url).searchParams.get("repo") ?? "";
  const repoId = /^[1-9]\d*$/.test(repo) ? Number(repo) : NaN;
  if (!Number.isSafeInteger(repoId))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "repo must be a repository's id",
    });
  return answered(
    await KeysClient.held(
      { KeysDomain: call.env.KeysDomain, token },
      { repoId },
    ),
  );
}

async function postKeyUse(call: KeyCall): Promise<Response> {
  const token = await engineClaim(call);
  const { env, request } = call;
  const question = await questionOf(request);
  const given: unknown = Reflect.get(Object(question), "key");
  const id = typeof given === "string" ? KeyPlace.parseKeyId(given) : undefined;
  if (id === undefined || !id.scope.startsWith("r"))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "key must be a repository's key's id",
    });
  return answered(
    await KeysClient.use(
      { KeysDomain: env.KeysDomain, token },
      { repoId: Number(id.scope.slice(1)) },
      question,
    ),
  );
}

export { getKeys, postKeyUse };
