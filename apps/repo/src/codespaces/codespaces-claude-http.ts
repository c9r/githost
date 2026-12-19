// The codespaces-claude aspect's HTTP, inside an account's keys object (KeysDomain.codespaces): each body read with
// care, and one operation a route (codespaces-claude-ops.ts). Who may was decided before: api's claim, at an
// account's level only (CodespacesHttp.requireScope).
import type { OpenedClaims as ClaimsOpened } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Matched } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import type * as CodespacesClaude from "./codespaces-claude.ts";
import * as CodespacesClaudeOps from "./codespaces-claude-ops.ts";

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** A sealed box, at most, in characters: a login is a few hundred bytes, and its box a little more. */
const MAX_BOX = 65_536;

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

const idOf = (v: unknown, what: string): number =>
  isId(v) ? v : contract(what + ": an id");

const timeOf = (v: unknown, what: string): number =>
  isId(v) ? v : contract(what + ": a time in ms");

const bootOf = (v: unknown): string =>
  typeof v === "string" && /^[0-9a-f-]{36}$/.test(v)
    ? v
    : contract("boot: the container start's id");

const boxOf = (v: unknown, what: string): string =>
  typeof v === "string" && v !== "" && v.length <= MAX_BOX
    ? v
    : contract(what + ": a sealed box");

function holdOf(b: Record<string, unknown>): CodespacesClaude.LoginHold {
  const put = b["put"];
  return {
    agentId: idOf(b["agentId"], "agentId"),
    boot: bootOf(b["boot"]),
    generation: idOf(b["generation"], "generation"),
    put:
      put === null || put === undefined
        ? null
        : {
            box: boxOf(Reflect.get(Object(put), "box"), "put.box"),
            expiresAt: timeOf(
              Reflect.get(Object(put), "expiresAt"),
              "put.expiresAt",
            ),
          },
  };
}

function carryOf(b: Record<string, unknown>): CodespacesClaude.LoginCarry {
  const holder = b["holder"];
  return {
    box: boxOf(b["box"], "box"),
    expiresAt: timeOf(b["expiresAt"], "expiresAt"),
    generation: idOf(b["generation"], "generation"),
    by: idOf(b["by"], "by"),
    holder:
      holder === null || holder === undefined
        ? null
        : {
            boot: bootOf(Reflect.get(Object(holder), "boot")),
            agentId: idOf(Reflect.get(Object(holder), "agentId"), "agentId"),
            until: timeOf(Reflect.get(Object(holder), "until"), "until"),
          },
  };
}

async function answer(
  context: CodespacesClaudeOps.Context,
  request: Request,
  { route }: Matched,
  opened: ClaimsOpened | undefined,
): Promise<Response> {
  // Nothing but api's own claim for these answers them, and that claim answers nothing else (KeysDomain).
  if (
    opened?.claims.kind !== "service" ||
    opened.claims.purpose !== "codespaces-claude"
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "This claim isn't for these secrets",
    });
  // auth asks one thing, whether there's a credential; everything that answers a box is api's alone.
  if (
    opened.iss !== (route.path === "/codespaces/claude/kept" ? "auth" : "api")
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "This claim isn't for these secrets",
    });
  const now = Date.now();
  const b = await readObject(request);
  switch (route.path) {
    case "/codespaces/claude/kept":
      return json(
        CodespacesClaudeOps.kept(context, idOf(b["agentId"], "agentId")),
      );
    case "/codespaces/claude/runtime":
      // None named, as while a deploy has replaced this Worker and not yet its callers: only a credential
      // that's for all the person's agents, so no running agent's call fails and none gets one it isn't for.
      return json(
        CodespacesClaudeOps.runtime(
          context,
          b["agentId"] === undefined ? 0 : idOf(b["agentId"], "agentId"),
        ),
      );
    case "/codespaces/claude/login/ask":
      return json(
        CodespacesClaudeOps.ask(
          context,
          { agentId: idOf(b["agentId"], "agentId"), boot: bootOf(b["boot"]) },
          now,
        ),
      );
    case "/codespaces/claude/login/hold":
      return json(CodespacesClaudeOps.hold(context, holdOf(b), now));
    case "/codespaces/claude/login/release":
      CodespacesClaudeOps.release(
        context,
        { agentId: idOf(b["agentId"], "agentId"), boot: bootOf(b["boot"]) },
        now,
      );
      return new Response(null, { status: 204 });
    case "/codespaces/claude/login/refuse":
      CodespacesClaudeOps.refuse(
        context,
        { agentId: idOf(b["agentId"], "agentId") },
        now,
      );
      return new Response(null, { status: 204 });
    case "/codespaces/claude/login/carry":
      return json(CodespacesClaudeOps.carry(context, carryOf(b), now));
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { answer };
