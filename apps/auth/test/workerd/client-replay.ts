// Replaying a contract fixture through a typed client: a fake namespace answers with the fixture's
// status and answer, and records what the client sent, so the test can check the client sent the
// fixture's request (object, method, path and query, body, the caller's credential) and decoded
// its answer or threw its error. The callee's tests replay the same fixtures against the Domain.

import type * as Client from "../../src/client.ts";
import type * as Account from "../../src/account/account.ts";
import { ACCOUNTS, type Fixture } from "../fixtures/fixture.ts";

/** What the fake saw: one entry per call. */
interface Sent {
  readonly name: string | null;
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

/** The credential the replay hands the client; the fake checks it arrives as the bearer. */
const TOKEN = "fixture-credential";

type AnyFixture = Fixture<unknown, unknown>;

function stub(f: AnyFixture, sent: Sent[], name: string | null) {
  return {
    async fetch(input: string, init?: RequestInit): Promise<Response> {
      const url = new URL(input);
      const headers = new Headers(init?.headers);
      const text = typeof init?.body === "string" ? init.body : null;
      const parsed: unknown = text === null ? null : JSON.parse(text);
      sent.push({
        name,
        method: init?.method ?? "GET",
        path: url.pathname + url.search,
        authorization: headers.get("Authorization"),
        body: parsed,
      });
      return new Response(f.answer === null ? null : JSON.stringify(f.answer), {
        status: f.status,
        headers: { "Content-Type": "application/json" },
      });
    },
  };
}

/** An Account namespace for both kinds of call: a Workers Response is a DomainResponse too. */
function account(
  f: AnyFixture,
  sent: Sent[],
): Client.AccountAccess & Client.AccountStreamAccess {
  return {
    AccountDomain: { getByName: (name: string) => stub(f, sent, name) },
    token: TOKEN,
  };
}

/** An Account namespace as a machine call takes it: a Request's body and headers passed on as they came. */
function machineAccount(f: AnyFixture, sent: Sent[]) {
  return {
    AccountDomain: { getByName: (name: string) => stub(f, sent, name) },
    token: TOKEN,
  };
}

function service(f: AnyFixture, sent: Sent[]): Client.ServiceAccess {
  return { AuthService: stub(f, sent, null), token: TOKEN };
}

function refOf(f: AnyFixture): Account.Ref {
  if (f.account === null) throw new Error(f.name + ": no account");
  return { accountId: ACCOUNTS[f.account] };
}

/** The fixture path's `:name` parameters, in the route's order. */
function arg(f: AnyFixture, index: number): string {
  const names = f.route.split("/");
  const values = (f.path.split("?")[0] ?? "").split("/");
  const at = names.flatMap((n, i) => (n.startsWith(":") ? [i] : []))[index];
  const value = at === undefined ? undefined : values[at];
  if (value === undefined) throw new Error(f.name + ": no parameter " + index);
  return decodeURIComponent(value);
}

function paramsOf(f: AnyFixture): URLSearchParams {
  return new URLSearchParams(f.path.split("?")[1] ?? "");
}

const num = (p: URLSearchParams, k: string): number | null =>
  p.has(k) ? Number(p.get(k)) : null;
const num1 = (p: URLSearchParams, k: string): number => Number(p.get(k));
const str = (p: URLSearchParams, k: string): string | null => p.get(k);
const str1 = (p: URLSearchParams, k: string): string => p.get(k) ?? "";

export type { AnyFixture, Sent };
export {
  TOKEN,
  account,
  machineAccount,
  arg,
  num,
  num1,
  paramsOf,
  refOf,
  service,
  str,
  str1,
};
