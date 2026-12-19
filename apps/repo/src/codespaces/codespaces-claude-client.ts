// The codespaces-claude aspect's typed client (backend-client): one function a route, each one call to an
// account's keys object (`a<id>`), on a `codespaces-claude` claim: auth's for `kept`, api's for the rest.
import {
  type DomainStub,
  fetchDomain,
  formatAuthorization,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as CodespacesClaude from "./codespaces-claude.ts";

interface Access {
  readonly KeysDomain: { getByName(name: string): DomainStub };
  readonly token: string;
}

/** Whose keys object: an account's. */
interface AccountRef {
  readonly accountId: number;
}

async function call<T>(
  access: Access,
  ref: AccountRef,
  path: string,
  body: unknown,
): Promise<T | undefined> {
  const response = await fetchDomain(
    access.KeysDomain.getByName("a" + String(ref.accountId)),
    "https://keys.local/codespaces/claude" + path,
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  if (response.status === 204) return undefined;
  return await response.json<T>();
}

/** Whether the account keeps a model credential for this agent (auth's claim, acting for the account). */
const kept = async (
  access: Access,
  ref: AccountRef,
  body: CodespacesClaude.RuntimeAsk,
): Promise<CodespacesClaude.RuntimeKept> => {
  const answer = await call<CodespacesClaude.RuntimeKept>(
    access,
    ref,
    "/kept",
    body,
  );
  if (answer === undefined) throw new Error("keys: kept answered nothing");
  return answer;
};

const runtime = async (
  access: Access,
  ref: AccountRef,
  body: CodespacesClaude.RuntimeAsk,
): Promise<CodespacesClaude.Runtime> =>
  (await call<CodespacesClaude.Runtime>(access, ref, "/runtime", body)) ?? {
    runtime: null,
  };

async function ask(
  access: Access,
  ref: AccountRef,
  body: CodespacesClaude.LoginAsk,
): Promise<CodespacesClaude.LoginGiven> {
  const answer = await call<CodespacesClaude.LoginGiven>(
    access,
    ref,
    "/login/ask",
    body,
  );
  if (answer === undefined) throw new Error("keys: ask answered nothing");
  return answer;
}

async function hold(
  access: Access,
  ref: AccountRef,
  body: CodespacesClaude.LoginHold,
): Promise<CodespacesClaude.LoginHeld & { readonly again?: true }> {
  const answer = await call<
    CodespacesClaude.LoginHeld & { readonly again?: true }
  >(access, ref, "/login/hold", body);
  if (answer === undefined) throw new Error("keys: hold answered nothing");
  return answer;
}

async function release(
  access: Access,
  ref: AccountRef,
  body: CodespacesClaude.LoginRelease,
): Promise<void> {
  await call(access, ref, "/login/release", body);
}

async function refuse(
  access: Access,
  ref: AccountRef,
  body: CodespacesClaude.LoginRefuse,
): Promise<void> {
  await call(access, ref, "/login/refuse", body);
}

async function carry(
  access: Access,
  ref: AccountRef,
  body: CodespacesClaude.LoginCarry,
): Promise<CodespacesClaude.LoginCarried> {
  const answer = await call<CodespacesClaude.LoginCarried>(
    access,
    ref,
    "/login/carry",
    body,
  );
  if (answer === undefined) throw new Error("keys: carry answered nothing");
  return answer;
}

export type { Access, AccountRef };
export { ask, carry, hold, kept, refuse, release, runtime };
