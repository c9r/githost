// The claude aspect's routes (backend-routing), at an owner's object: its Claude key, and a
// container's leave to spend on it.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as Claude from "./claude.ts";
import * as LoginOps from "./claude-login-ops.ts";
import * as ClaudeOps from "./claude-ops.ts";

/** PUT /claude-key: give a key, or replace the one there. */
async function putKey(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = ClaudeOps.parseKeyBody(await AccountOps.readJson(request));
  return AccountOps.json(await ClaudeOps.putKey(access, body, Date.now()));
}

/** GET /claude-key: whether there is one. */
async function getKey(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await ClaudeOps.getKey(access));
}

/** DELETE /claude-key: forget it. */
async function deleteKey(access: Account.ContextAccess): Promise<Response> {
  await ClaudeOps.removeKey(access);
  return new Response(null, { status: 204 });
}

/** POST /claude/spend: may this agent call Claude, and with what key. */
async function postSpend(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  // No body: a container's start or a token count, with nothing to hold.
  const text = await request.text();
  const call = ClaudeOps.parseCall(
    text === "" ? null : await AccountOps.readJson(new Response(text)),
  );
  return AccountOps.json(await ClaudeOps.spend(access, call));
}

/**
 * POST /claude-login: the owner's sign-in, sealed, for a container start that hasn't had it, and the lease. Every
 * outcome is 200 with its kind (Claude.LoginGiven), so the engine says what the container hears.
 */
async function postLogin(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = Claude.parseLoginAsk(await AccountOps.readJson(request));
  return AccountOps.json(await LoginOps.ask(access, body, Date.now()));
}

/** PUT /claude-login: a refreshed pair from the holder, kept if it's later (Claude.LoginHeld). */
async function putLogin(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = Claude.parseLoginPut(await AccountOps.readJson(request));
  const put = { box: body.box, expiresAt: body.expiresAt };
  return AccountOps.json(
    await LoginOps.hold(access, body.boot, body.generation, put, Date.now()),
  );
}

/** POST /claude-login/lease: the holder, still there (Claude.LoginHeld). */
async function renewLogin(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = Claude.parseLoginRenew(await AccountOps.readJson(request));
  return AccountOps.json(
    await LoginOps.hold(
      access,
      body.boot,
      body.generation,
      undefined,
      Date.now(),
    ),
  );
}

/** GET /claude-login: whether it's kept and who holds its lease (Claude.LoginHolding), for the account's people. */
async function getLogin(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await LoginOps.holding(access, Date.now()));
}

/** PUT /claude-login/seed: a person sets the sign-in (Claude.LoginSet); never answered back. */
async function putSeed(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  return AccountOps.json(
    await LoginOps.setLogin(
      access,
      await AccountOps.readJson(request),
      Date.now(),
    ),
  );
}

/** DELETE /claude-login/seed: forget it; its holder hears `gone`. */
async function deleteSeed(access: Account.ContextAccess): Promise<Response> {
  await LoginOps.forgetLogin(access, Date.now());
  return new Response(null, { status: 204 });
}

/** DELETE /claude-login/lease: the container start in the body lets it go ({boot}). */
async function releaseLogin(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = Claude.parseLoginRelease(await AccountOps.readJson(request));
  LoginOps.release(access, body.boot, Date.now());
  return new Response(null, { status: 204 });
}

export {
  deleteKey,
  deleteSeed,
  getKey,
  getLogin,
  postLogin,
  postSpend,
  putKey,
  putLogin,
  putSeed,
  releaseLogin,
  renewLogin,
};
