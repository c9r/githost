// Replaying a contract fixture against a typed client: a fake namespace answers the fixture's
// status and answer, and the test checks the client sent exactly the fixture's request (object,
// method, path and query, body, the caller's seal) and decoded its answer, or threw its error.
// The callee's tests replay the same fixtures against the Domain itself.

import { expect } from "vitest";
import type {
  DomainRequestInit,
  DomainResponse,
  DomainStub,
} from "@githost/lib/domain-fetch";
import type { Fixture } from "./fixtures/fixture.ts";

/** What the fake namespace saw: one entry per call. */
interface Sent {
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

const SEAL = "fixture-seal";

/** A namespace that answers every call with the fixture's status and answer, recording the call. */
function fakeNamespace(
  f: Fixture<unknown, unknown>,
  sent: Sent[],
): { getByName(name: string): DomainStub } {
  return {
    getByName(name: string): DomainStub {
      return {
        async fetch(
          input: string,
          init?: DomainRequestInit,
        ): Promise<DomainResponse> {
          const url = new URL(input);
          const headers = new Headers(init?.headers);
          const text = typeof init?.body === "string" ? init.body : null;
          sent.push({
            name,
            method: init?.method ?? "GET",
            path: url.pathname + url.search,
            authorization: headers.get("Authorization"),
            body: text === null ? null : JSON.parse(text),
          });
          return new Response(
            f.answer === null ? null : JSON.stringify(f.answer),
            {
              status: f.status,
              headers: { "Content-Type": "application/json" },
            },
          );
        },
      };
    },
  };
}

/**
 * Replay `f` through `call`, which makes the client call with the access it's given. A 2xx
 * fixture's answer is what the client returns (a void client returns nothing); any other is the
 * HttpError the client throws.
 */
async function replay(
  f: Fixture<unknown, unknown>,
  call: (
    namespace: { getByName(name: string): DomainStub },
    token: string,
  ) => Promise<unknown>,
): Promise<void> {
  const sent: Sent[] = [];
  const namespace = fakeNamespace(f, sent);
  if (f.status < 300) {
    const out = await call(namespace, SEAL);
    expect(out ?? null).toEqual(f.answer);
  } else {
    const error =
      f.answer !== null && typeof f.answer === "object" && "type" in f.answer
        ? { status: f.status, type: f.answer.type }
        : { status: f.status };
    await expect(call(namespace, SEAL)).rejects.toMatchObject(error);
  }
  expect(sent).toEqual([
    {
      // A service-scope call addresses no object: its test takes the binding as getByName("").
      name: f.object?.name ?? "",
      method: f.method,
      path: f.path,
      authorization: "Bearer " + SEAL,
      body: f.body,
    },
  ]);
}

export type { Sent };
export { replay };
