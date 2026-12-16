// What a container's HTTPS calls to one host pass through, when its caller has a key that goes there
// (program projects/keys/PLAN.md). The program sent a stand-in; here it becomes the key, if githost says
// so now, and goes out by the door. A call with no stand-in in it goes on as it was, and githost isn't
// asked anything.
//
// One of these is registered for each host, and knows which from its props: Cloudflare matches an
// intercept on the certificate's name but builds the address from the `Host` header, and the caller
// chooses both.
//
// Refused before asking, because no answer could make it safe: TRACE, which sends a key back; a change of
// protocol; and a header by which some services let a caller name another method or path.
//
// Subrequests: 1 with no stand-in; otherwise one question for each key, at most MAX_KEYS, and the call.
import * as Door from "./door.ts";
import type * as KeyRule from "@githost/lib/key-rule";
import * as KeySwap from "./key-swap.ts";

/** Most keys one request may use: some services want two (an application's, and an account's). */
const MAX_KEYS = 2;

/** What ContainerDomain gives an intercept. Set from githost's answers, never from the container. */
interface KeyEgressProps {
  /** Who is calling, for the record: "agent 7", "job 12/34/1". */
  readonly who: string;
  /** The one host this answers for. */
  readonly host: string;
  readonly standIns: readonly KeySwap.StandIn[];
}

/** May the caller use this key for this call now, and its value; or why not, in words its person can act on. */
type KeyAnswer =
  | { readonly may: true; readonly value: string }
  | { readonly may: false; readonly message: string };

interface KeyEgress extends KeyEgressProps {
  /** One call to githost. Throws when githost doesn't answer, which says nothing about the key. */
  readonly ask: (of: {
    readonly key: string;
    readonly host: string;
    readonly call: KeyRule.Call;
  }) => Promise<KeyAnswer>;
  readonly send: Door.Send;
}

/** Of the connection, or about who is calling: not the caller's to send on with a key. */
const NOT_SENT =
  /^(?:host|connection|keep-alive|transfer-encoding|te|trailer|upgrade|expect|proxy-.*|forwarded|x-forwarded-.*|x-real-ip|cf-.*)$/;

/** Headers by which some services let a caller name another method or path than the request's. */
const OTHERWISE =
  /^(?:x-http-method(?:-override)?|x-method-override|x-original-(?:url|uri|method)|x-rewrite-url|x-forwarded-(?:uri|url|path|prefix|method)|x-envoy-original-path)$/;

/** A key's value as a header can carry it whole. */
const VALUE = /^[\x21-\x7e]+$/;

/** A refusal, in the places programs look for an error's words. */
function refused(status: number, why: string): Response {
  const message = "githost: " + why;
  return Response.json(
    { message, error: message, errors: [{ code: status, message }] },
    {
      status,
      headers: {
        "x-githost-refused": "key",
        ...(status === 503 ? { "retry-after": "2" } : {}),
      },
    },
  );
}

/** A container's call to `egress.host`. */
async function keyEgress(
  request: Request,
  egress: KeyEgress,
): Promise<Response> {
  const refuse = async (status: number, why: string): Promise<Response> => {
    await request.body?.cancel();
    return refused(status, why);
  };
  const url = new URL(request.url);
  if (url.protocol !== "https:" || url.host !== egress.host)
    return await refuse(
      421,
      "this connection is to " + egress.host + ", and its Host names another",
    );
  const found = KeySwap.found(request.headers, egress.standIns);
  if (found.length === 0)
    return await egress.send(new Request(request, { redirect: "manual" }));

  const keys = [...new Set(found.map((f) => f.key))];
  if (keys.length > MAX_KEYS)
    return await refuse(403, "one request may use two keys at most");
  if (request.method === "TRACE" || request.headers.has("upgrade"))
    return await refuse(403, "a key can't be used for TRACE, or to upgrade");
  for (const name of request.headers.keys())
    if (OTHERWISE.test(name))
      return await refuse(
        403,
        "a key can't be used with `" +
          name +
          "`, which could name another call",
      );
  let answers: readonly (readonly [string, KeyAnswer])[];
  try {
    answers = await Promise.all(
      keys.map(
        async (key) =>
          [
            key,
            await egress.ask({
              key,
              host: egress.host,
              call: {
                method: request.method,
                path: url.pathname,
                places: found
                  .filter((f) => f.key === key)
                  .map(({ header, how }) => ({ header, how })),
              },
            }),
          ] as const,
      ),
    );
  } catch (error) {
    console.error("key-egress: may it use", egress.who, error);
    return await refuse(503, "couldn't check this key. Try again shortly");
  }
  const values = new Map<string, string>();
  for (const [key, answer] of answers) {
    if (!answer.may) return await refuse(403, answer.message);
    if (!VALUE.test(answer.value))
      return await refuse(403, "this key can't be sent in a header");
    values.set(key, answer.value);
  }
  return await Door.passOn(
    {
      origin: url.origin,
      // Judged by githost, for each key.
      calls: [[request.method, /^/]],
      headers: [...request.headers.keys()].filter((h) => !NOT_SENT.test(h)),
    },
    request,
    {
      who: egress.who,
      path: url.pathname,
      search: url.search,
      add: KeySwap.swapped(request.headers, egress.standIns, values),
      using: "key " + keys.join(" "),
      hide: [...values.values()].flatMap(KeySwap.formsOf),
    },
    egress.send,
  );
}

export type {
  KeyAnswer as Answer,
  KeyEgressProps as Props,
  KeyEgress as Egress,
};
export { MAX_KEYS, keyEgress };
