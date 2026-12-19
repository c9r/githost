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
// protocol; and a header, or a name in the query, by which some services let a caller name another method
// or path. Some read that from a form's body too, which isn't looked at: the page says so.
//
// Subrequests: 1 with no stand-in; otherwise one question for each key, at most MAX_KEYS, and the call.
import * as Door from "./door.ts";
import { openBox } from "@githost/lib/sealed-box";
import * as KeyPlace from "@githost/lib/key-place";
import * as Hidden from "./hidden.ts";
import * as KeySwap from "./key-swap.ts";
import * as SecretUse from "./secret-use.ts";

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

/** May the caller use this key for this call now? */
interface KeyQuestion extends KeyPlace.Request {
  readonly key: string;
}

/** The key, sealed, and where its box says it goes; or why not, in words the caller's person can act on. */
type KeyAnswer =
  | {
      readonly may: true;
      readonly box: string;
      readonly where: Pick<KeyPlace.Place, "hosts" | "headers">;
      /** The key id the box was sealed under, for a key or a secret restored from a backup; else the key's own. */
      readonly sealedAs?: string;
    }
  | { readonly may: false; readonly message: string };

interface KeyEgress extends KeyEgressProps {
  /** One call to githost. Throws when githost doesn't answer, which says nothing about the key. */
  readonly ask: (question: KeyQuestion) => Promise<KeyAnswer>;
  /** What opens people's keys: this Worker's alone (CLAUDE_KEYS, until they share a ring). */
  readonly opens: string;
  readonly send: Door.Send;
  readonly sized: Hidden.Sized;
}

/** Of the connection, or about who is calling: not the caller's to send on with a key. */
const NOT_SENT =
  /^(?:host|connection|keep-alive|transfer-encoding|te|trailer|upgrade|expect|proxy-.*|forwarded|x-forwarded-.*|x-real-ip|cf-.*)$/;

/** Headers by which some services let a caller name another method or path than the request's. */
const OTHERWISE =
  /^(?:x-http-method(?:-override)?|x-method-override|x-original-(?:url|uri|method)|x-rewrite-url|x-forwarded-(?:uri|url|path|prefix|method)|x-envoy-original-path)$/;

/** The same in a query. */
const OTHERWISE_ASKED = [
  "_method",
  "$httpmethod",
  "httpmethod",
  "x-http-method-override",
];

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

/**
 * The key's value, when its box was sealed for this host and these headers. Checked here too, so that a
 * row changed where keys are kept can't send one anywhere its owner didn't say.
 */
async function valueOf(
  opens: string,
  question: KeyQuestion,
  { box, where, sealedAs }: Extract<KeyAnswer, { readonly may: true }>,
): Promise<string | undefined> {
  const sealedFor =
    where.hosts.includes(question.host) &&
    question.headers.every((h) =>
      where.headers.some((w) => w.header === h.header && w.how === h.how),
    );
  if (!sealedFor) return undefined;
  // A held-back codespace secret's box is bound to its level and name (repo's codespaces.ts), its place kept
  // beside it and judged by its level's object on every ask; a saved key's, to the key and its place.
  const value = await openBox(
    opens,
    SecretUse.boxContextOf(sealedAs ?? question.key) ??
      KeyPlace.boxContext(sealedAs ?? question.key, where),
    box,
  );
  return value !== undefined && VALUE.test(value) ? value : undefined;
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
  for (const name of url.searchParams.keys())
    if (OTHERWISE_ASKED.includes(name.toLowerCase()))
      return await refuse(
        403,
        "a key can't be used with `" +
          name +
          "` in the query, which could name another call",
      );
  const questionOf = (key: string): KeyQuestion => ({
    key,
    host: egress.host,
    method: request.method,
    path: url.pathname,
    headers: found
      .filter((f) => f.key === key)
      .map(({ header, how }) => ({ header, how })),
  });
  let answers: readonly (readonly [string, KeyAnswer])[];
  try {
    answers = await Promise.all(
      keys.map(
        async (key) => [key, await egress.ask(questionOf(key))] as const,
      ),
    );
  } catch (error) {
    console.error("key-egress: may it use", egress.who, error);
    return await refuse(503, "couldn't check this key. Try again shortly");
  }
  const values = new Map<string, string>();
  for (const [key, answer] of answers) {
    if (!answer.may) return await refuse(403, answer.message);
    const value = await valueOf(egress.opens, questionOf(key), answer);
    if (value === undefined)
      return await refuse(
        403,
        "this key can't be opened for this call. Save it again",
      );
    values.set(key, value);
  }
  const answer = await Door.passOn(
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
      add: {
        ...KeySwap.swapped(request.headers, egress.standIns, values),
        // Ask for the answer plain, and `send` keeps it as the origin sent it (encodeResponseBody: "manual").
        // Measured on Cloudflare: almost every service honors identity, so the answer arrives plain and
        // passes through with its length — ranges, HEAD and a trickling stream kept. A service that
        // compresses anyway: in production the edge decodes it to honor identity (plain, header stripped);
        // locally `manual` leaves it raw with a true header, which hidden.ts undoes. Either way a
        // content-encoding that reaches the scrubber means the body really is still compressed (something
        // nothing could decode), never a readable answer wearing a stale label. Asking for gzip instead
        // would make the ordinary answer the compressed one and lose the length and ranges with it.
        "accept-encoding": "identity",
      },
      using: "key " + keys.join(" "),
      // Taken out below, in one pass and without changing the answer's length.
      hide: [],
    },
    egress.send,
  );
  const clean = await Hidden.hidden(
    answer,
    [...values.values()].flatMap(KeySwap.formsOf),
    egress.sized,
  );
  if (clean !== undefined) return clean;
  await answer.body?.cancel();
  return refused(
    502,
    "the request was sent, but the answer came compressed in a way that can't be checked for the key",
  );
}

/**
 * The `send` the key door must use: an ordinary fetch that asks the runtime to leave the answer's body
 * encoded as the origin sent it (`encodeResponseBody: "manual"`). hidden.ts reads the body to find the key,
 * and without this the runtime decodes gzip and brotli on the way in and may leave a stale content-encoding
 * header, so hidden.ts can't tell a readable answer from a still-compressed one and refuses it. Measured on
 * Cloudflare, the option takes effect only on the fetch call, never on the Request object, which is why the
 * door (which builds the Request) can't set it and whoever does the sending must. Whatever wires a
 * ContainerEgress for the key door passes this as `send`.
 */
const egressSend: Door.Send = (request) => fetch(request, MANUAL);

/**
 * encodeResponseBody is a workerd fetch option: the engine's runtime RequestInit has it, Node's (which the
 * test tsconfig compiles against) doesn't, so the init states it beside RequestInit, true under both.
 */
const MANUAL: RequestInit & { readonly encodeResponseBody: "manual" } = {
  encodeResponseBody: "manual",
};

export type {
  KeyAnswer as Answer,
  KeyEgressProps as Props,
  KeyEgress as Egress,
  KeyQuestion as Question,
};
export { MAX_KEYS, egressSend, keyEgress };
