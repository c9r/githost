// The forks aspect's HTTP surface in the Repo DO (forks-routes.ts): the parent's snapshot and refs
// page, and the list. The route table's row decides who may call; each handler checks the rest.
import * as Acts from "../acts/acts.ts";
import { parsePrincipalClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { isRefName } from "../refs/refs.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import type * as Forks from "./forks.ts";
import { MAX_READERS } from "./forks.ts";
import { isLentPacks } from "../repo/repo-messages.ts";
import * as ForksOps from "./forks-ops.ts";
import * as ForksUpstream from "./forks-upstream.ts";
import { FORKS_ROUTES } from "./forks-routes.ts";

const isVisibility = (v: unknown): v is Repo.Visibility =>
  v === "public" || v === "private" || v === "internal";

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** {accountId, ownerId}, as Repo.Actor; undefined when it isn't one. */
function actorOf(v: unknown): Repo.Actor | undefined {
  const accountId: unknown = Reflect.get(Object(v), "accountId");
  const ownerId: unknown = Reflect.get(Object(v), "ownerId") ?? null;
  if (!isId(accountId) || (ownerId !== null && !isId(ownerId)))
    return undefined;
  return { accountId, ownerId };
}

/** POST /forks/snapshot's body, or 400. */
function parseSnapshot(body: Record<string, unknown>): Forks.SnapshotRequest {
  const fork = body["fork"];
  if (typeof fork !== "object" || fork === null)
    return Parse.contract("fork must be {repoId, ownerId, name}");
  const f = fork as Record<string, unknown>;
  if (
    !isId(f["repoId"]) ||
    !isId(f["ownerId"]) ||
    typeof f["name"] !== "string"
  )
    return Parse.contract("fork must be {repoId, ownerId, name}");
  const only = body["defaultBranchOnly"] ?? false;
  if (typeof only !== "boolean")
    return Parse.contract("defaultBranchOnly must be a boolean");
  return {
    fork: {
      repoId: f["repoId"],
      ownerId: f["ownerId"],
      name: f["name"],
    },
    defaultBranchOnly: only,
  };
}

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** POST /forks/synchronized's body, or 400. */
function parseSynchronized(body: Record<string, unknown>): Forks.Synchronized {
  const { head, ref, before, after, forced, act } = body;
  if (
    !isId(head) ||
    typeof ref !== "string" ||
    typeof before !== "string" ||
    !OID.test(before) ||
    typeof after !== "string" ||
    !OID.test(after) ||
    typeof forced !== "boolean"
  )
    return Parse.contract(
      "synchronized takes {head, ref, before, after, forced, act}",
    );
  const told = Acts.parseTold(act);
  if (told === undefined) return Parse.contract("act must be a list of acts");
  return { head, ref, before, after, forced, act: told };
}

async function routeForks(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(FORKS_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  switch (route.path) {
    case "/forks/snapshot": {
      const req = parseSnapshot(await readObject(request));
      return json(await ForksOps.snapshot(access, req, now));
    }
    case "/forks/lend": {
      const body = await readObject(request);
      const base = body["base"];
      const networkId = body["networkId"];
      const track = body["track"] ?? null;
      const ref = body["ref"] ?? null;
      const visibility = body["visibility"];
      const reader = Acts.parse(body["reader"]);
      const rawCaller = body["caller"] ?? null;
      const caller =
        rawCaller === null ? null : parsePrincipalClaims(rawCaller);
      if (
        reader === undefined ||
        caller === undefined ||
        (caller !== null && caller.id !== reader.accountId) ||
        !isId(base) ||
        !isId(networkId) ||
        !isVisibility(visibility) ||
        (track !== null && typeof track !== "string") ||
        (ref !== null && typeof ref !== "string")
      )
        return Parse.contract(
          "lend takes {base, networkId, visibility, reader, caller?, track?, ref?}",
        );
      return json(
        await ForksOps.lend(access, {
          base,
          networkId,
          visibility,
          track,
          ref,
          reader,
          caller,
        }),
      );
    }
    case "/forks/readers": {
      const body = await readObject(request);
      const raw = body["readers"];
      const branch = body["branch"];
      const readers = Array.isArray(raw) ? raw.map(actorOf) : undefined;
      if (
        readers === undefined ||
        (branch !== undefined &&
          (typeof branch !== "string" || !isRefName("refs/heads/" + branch))) ||
        readers.length > MAX_READERS ||
        !readers.every((r) => r !== undefined)
      )
        return Parse.contract(
          "readers takes {readers: [{accountId, ownerId}], branch?}, at most " +
            String(MAX_READERS),
        );
      return json(await ForksOps.readersOf(access.context, readers, branch));
    }
    case "/forks/upstream": {
      const branch = url.searchParams.get("branch");
      if (branch === null || branch === "")
        return Parse.contract("branch is required");
      return json(await ForksUpstream.standing(access, branch));
    }
    case "/forks/merge-upstream": {
      const body = await readObject(request);
      const branch = body["branch"];
      if (typeof branch !== "string" || branch === "")
        return Parse.contract("merge-upstream takes {branch}");
      return json(await ForksUpstream.mergeUpstream(access, branch, now));
    }
    case "/forks/head-gone": {
      const body = await readObject(request);
      const head = body["head"];
      const packs = body["packs"] ?? [];
      const live = body["live"];
      const seq = body["seq"];
      const pulls = body["pulls"];
      // Who did it: null when not known (a head-gone queued before it was kept).
      const by = (body["by"] ?? null) === null ? null : actorOf(body["by"]);
      if (
        !isId(head) ||
        !isLentPacks(packs) ||
        typeof live !== "boolean" ||
        typeof seq !== "number" ||
        !Number.isSafeInteger(seq) ||
        by === undefined ||
        (pulls !== undefined && pulls !== false)
      )
        return Parse.contract(
          "head-gone takes {head, live, seq, packs?, by?, pulls?: false}",
        );
      return json(
        ForksOps.headGone(
          access,
          {
            head,
            live,
            seq,
            packs,
            by,
            ...(pulls === false ? { pulls } : {}),
          },
          now,
        ),
      );
    }
    case "/forks/synchronized": {
      return json(
        ForksOps.synchronized(
          access,
          parseSynchronized(await readObject(request)),
        ),
      );
    }
    case "/forks/refs": {
      const fork = Parse.queryInt(url, "fork");
      const visibility = url.searchParams.get("visibility");
      if (fork === undefined || !isVisibility(visibility))
        return Parse.contract("fork and visibility are required");
      return json(
        ForksOps.refsPage(
          access.context,
          fork,
          url.searchParams.get("after") ?? "",
          visibility,
        ),
      );
    }
    case "/forks": {
      const perPage = Parse.queryInt(url, "per_page") ?? 30;
      return json(
        await ForksOps.listForks(
          access,
          url.searchParams.get("cursor"),
          perPage,
          skipParam(url),
        ),
      );
    }
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { routeForks };
