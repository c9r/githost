// A person in an agent's machine (program#394, journey 1), from the browser: the machine page's island
// calls `/-/machine/<op>?agent=<owner/name>&…` (pages/-/machine/[op].ts), and this carries the call to the
// agent's Account, which decides who may (whoever may steer it, a person only, and only the login's person
// where it runs on a Claude login) and hands it on through its runner's queue to githostd's door in the
// container. A shell is one WebSocket held through the chain.
//
// What the door answers (crates/githostd/src/machine_door.rs), with paths relative to the agent's folder:
// - `shell?cols&rows`: a WebSocket; binary frames are the pty's bytes both ways, a text frame
//   `{"resize":[cols,rows]}` resizes it.
// - `ls?path`: `{entries:[{name,type,size,mtime,branch?}], truncated}`; no path is the folder itself, and is
//   recorded as arriving.
// - `file?path&offset&length`: bytes, at most 1 MiB; a negative offset counts from the end (a log's tail).
//   `x-size` and `x-mtime` say the whole file's. `take=1` records it as taken out.
// - `tar?path`: a folder as .tar.gz, recorded as taken out.
// - `lately?within`: what changed within that many seconds, newest first.
// - PUT `file?path`: the body written there; `If-None-Match: *` answers 412 when it exists. Recorded as put in.
//
// Refusals come as JSON `{message, type}`: 403 `machine-login-person-only` (it runs on someone's Claude
// login), 409 `not-running` (asleep: no machine to open yet), 404 (no such agent, or not yours to open).
//
// Bounds, in subrequests: 2 (the directory's login, then the agent's Account), plus the middleware's.
import * as SessionClient from "@githost/auth/session-client";
import type { Services } from "./services/request";
import { agentNamed } from "./account/sessions";

/** The ops the door serves, and the method each takes. */
const OPS: Readonly<Record<string, readonly string[]>> = {
  shell: ["GET"],
  ls: ["GET"],
  file: ["GET", "PUT"],
  tar: ["GET"],
  lately: ["GET"],
};

/** Whether `op` is one of the door's, called with a method it takes. */
export function isMachineCall(op: string, method: string): boolean {
  return OPS[op]?.includes(method) === true;
}

/**
 * Whether the call came from githost's own page. A WebSocket's handshake carries cookies but no CORS, so a
 * page elsewhere could otherwise open a shell as the viewer; a PUT could put a file in. `Sec-Fetch-Site`
 * where the browser sends it, else `Origin`, which every WebSocket handshake and every PUT carries.
 */
export function sameOrigin(request: Request, origin: string): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";
  const from = request.headers.get("origin");
  if (from !== null) return from === origin;
  return request.method === "GET" && request.headers.get("upgrade") === null;
}

/** Wake the agent `login`'s machine for a visit, the agent left asleep: auth's `POST /machine/wake`. */
export async function wakeMachine(s: Services, login: string): Promise<void> {
  const agent = await agentNamed(s, login);
  await s.withSeal(async (on) => {
    s.budget.spend("auth machine wake");
    const env = await s.env();
    await SessionClient.wakeMachine(
      { AccountDomain: env.AccountDomain, token: on ?? undefined },
      { accountId: agent.id },
    );
  });
}

/** Carry one call to the agent `login`'s Account, its answer as it comes. */
export async function machineCall(
  s: Services,
  login: string,
  op: string,
  request: Request,
): Promise<Response> {
  const agent = await agentNamed(s, login);
  return await s.withSeal(async (on) => {
    if (on === null)
      return new Response(JSON.stringify({ message: "Sign in first" }), {
        status: 401,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    s.budget.spend("auth machine");
    const env = await s.env();
    return await SessionClient.machine(
      { AccountDomain: env.AccountDomain, token: on },
      { accountId: agent.id },
      op,
      request,
    );
  });
}

/**
 * `gh codespace ssh`'s tunnel into the agent `login`'s codespace (program#394): the Dev Tunnels relay
 * WebSocket gh dials, carried to the agent's Account on web's claim for no one, with the `connect` tunnel
 * token gh presented (`Authorization: Tunnel …`) as its only credential; the Account checks it, and the
 * person it names. No session and no cookie count here: whoever holds the token is whom it was minted for.
 */
export async function tunnelCall(
  s: Services,
  login: string,
  tunnel: string,
): Promise<Response> {
  const agent = await agentNamed(s, login);
  s.budget.spend("auth codespace relay");
  const env = await s.env();
  return await SessionClient.codespaceRelay(
    {
      AccountDomain: env.AccountDomain,
      token: await s.claimOn("auth", "tunnel", null),
    },
    { accountId: agent.id },
    tunnel,
  );
}
