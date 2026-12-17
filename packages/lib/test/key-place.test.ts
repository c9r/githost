// Where a key may go: what a person may say, and which requests it lets through.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as KeyPlace from "../src/key-place.ts";

const GIVEN = {
  hosts: ["API.Cloudflare.com"],
  headers: [{ header: "Authorization", how: "bearer" }],
  calls: [
    {
      name: "deploy",
      method: "PUT",
      path: "/client/v4/accounts/*/workers/scripts/*",
    },
    { name: "look", method: "GET", path: "/client/v4/accounts/*/workers/**" },
  ],
};

function placeOf(value: unknown): KeyPlace.Place {
  const place = KeyPlace.readPlace(value);
  if (typeof place === "string") assert.fail(place);
  return place;
}

const PLACE = placeOf(GIVEN);
const HOST = "api.cloudflare.com";
const BEARER: KeyPlace.Header = { header: "authorization", how: "bearer" };
const ask = (method: string, path: string, host = HOST): KeyPlace.Verdict =>
  KeyPlace.judge(PLACE, { host, method, path, headers: [BEARER] });

void test("a place is kept in one form: lowercase, sorted, each host once", () => {
  const place = placeOf({
    ...GIVEN,
    hosts: ["b.example.com", "A.example.com", "a.EXAMPLE.com"],
  });
  assert.deepEqual(place.hosts, ["a.example.com", "b.example.com"]);
  assert.deepEqual(place.headers, [{ header: "authorization", how: "bearer" }]);
});

void test("a named call goes through, under its name", () => {
  assert.deepEqual(ask("PUT", "/client/v4/accounts/1/workers/scripts/maps"), {
    may: true,
    call: "deploy",
  });
  assert.deepEqual(
    ask("GET", "/client/v4/accounts/1/workers/scripts/maps/versions"),
    { may: true, call: "look" },
  );
  assert.deepEqual(ask("GET", "/client/v4/accounts/1/workers/a%20b"), {
    may: true,
    call: "look",
  });
});

void test("another host, method or path doesn't", () => {
  const no = (why: string) => ({ may: false, why });
  assert.deepEqual(
    ask(
      "PUT",
      "/client/v4/accounts/1/workers/scripts/maps",
      "api.cloudflare.com.evil.example",
    ),
    no("host"),
  );
  assert.deepEqual(
    ask("TRACE", "/client/v4/accounts/1/workers/x"),
    no("method"),
  );
  assert.deepEqual(
    ask("put", "/client/v4/accounts/1/workers/scripts/maps"),
    no("method"),
  );
  assert.deepEqual(ask("POST", "/client/v4/user/tokens"), no("path"));
  assert.deepEqual(
    ask("DELETE", "/client/v4/accounts/1/workers/scripts/maps"),
    no("path"),
  );
  // `*` is one segment, and `**` zero or more, as in every glob: /x/** takes /x.
  assert.deepEqual(
    ask("PUT", "/client/v4/accounts/1/workers/scripts/a/b"),
    no("path"),
  );
  assert.deepEqual(ask("GET", "/client/v4/accounts/1/workers"), {
    may: true,
    call: "look",
  });
  assert.deepEqual(ask("GET", "/client/v4/accounts/1"), no("path"));
  // A slash at the end is still a pattern's own: /x/** doesn't take /x/.
  assert.deepEqual(ask("GET", "/client/v4/accounts/1/workers/"), no("path"));
});

void test("a path that could be read another way matches nothing", () => {
  for (const tail of [
    "../../../user/tokens",
    "..",
    ".",
    "a/../b",
    "a//b",
    "a/",
    "..;/x",
    ".;a/x",
    "%2e%2e/x",
    "%2E/x",
    "a%2f..%2fb",
    "a%2f",
    "a%2f%2fb",
    "a%5cb",
    "a\\b",
    "a%252fb",
    "a%00",
    "a%0ab",
    "a%7f",
    "a%3b",
    "a%",
    "a%zz",
    "a?b",
    "a#b",
    "a b",
    "é",
  ])
    assert.deepEqual(
      ask("GET", "/client/v4/accounts/1/workers/" + tail),
      { may: false, why: "path" },
      tail,
    );
  assert.deepEqual(ask("GET", ""), { may: false, why: "path" });
});

void test("a place that names no calls takes any path at its hosts, and never TRACE", () => {
  const open = placeOf({ ...GIVEN, calls: null });
  assert.deepEqual(
    KeyPlace.judge(open, {
      host: HOST,
      method: "POST",
      path: "/x",
      headers: [BEARER],
    }),
    { may: true, call: null },
  );
  assert.deepEqual(
    KeyPlace.judge(open, {
      host: HOST,
      method: "TRACE",
      path: "/x",
      headers: [BEARER],
    }),
    { may: false, why: "method" },
  );
  assert.deepEqual(
    KeyPlace.judge(open, {
      host: "x.example.com",
      method: "GET",
      path: "/x",
      headers: [BEARER],
    }),
    { may: false, why: "host" },
  );
});

void test("a host is a public name, whole", () => {
  for (const host of [
    "api.example.com",
    "a-b.example.co",
    "xn--bcher-kva.example.com",
  ])
    assert.equal(KeyPlace.readHost(host), host);
  for (const host of [
    "",
    "com",
    "localhost",
    "a.localhost",
    "gateway.internal",
    "printer.local",
    "10.0.0.1",
    "1.2.3.4",
    "[::1]",
    "0x7f.1",
    "*.example.com",
    "example.com:8080",
    "https://example.com",
    "example.com/",
    "example.com.",
    "-a.example.com",
    "a..example.com",
    "a_b.example.com",
    "bücher.example.com",
    "a".repeat(64) + ".example.com",
    7,
    null,
  ])
    assert.equal(KeyPlace.readHost(host), undefined, String(host));
});

void test("a place that isn't one is refused in words", () => {
  const bad = (part: object): void => {
    assert.equal(
      typeof KeyPlace.readPlace({ ...GIVEN, ...part }),
      "string",
      JSON.stringify(part),
    );
  };
  bad({ hosts: [] });
  bad({
    hosts: Array.from({ length: 9 }, (_, i) => `h${String(i)}.example.com`),
  });
  bad({ headers: [] });
  bad({ headers: [{ header: "host", how: "bare" }] });
  bad({ headers: [{ header: "x y", how: "bare" }] });
  bad({ headers: [{ header: "x-key", how: "basic" }] });
  bad({ headers: [{ header: "x-key", how: "body" }] });
  bad({
    headers: [
      { header: "x-key", how: "bare" },
      { header: "X-Key", how: "bare" },
    ],
  });
  bad({ calls: [] });
  bad({ calls: undefined });
  const call = { name: "deploy", method: "GET", path: "/a" };
  for (const part of [
    { name: "" },
    { name: " a" },
    { name: "a\nb" },
    { method: "TRACE" },
    { method: "*" },
  ])
    bad({ calls: [{ ...call, ...part }] });
  for (const path of [
    "a",
    "",
    "/a//b",
    "/a//",
    "//",
    "/**/a",
    "/a*",
    "/a/../b",
    "/..;x",
    "/%2e",
    "/a?b",
    "/a b",
  ])
    bad({ calls: [{ ...call, path }] });
  for (const value of [null, [], "x"])
    assert.equal(typeof KeyPlace.readPlace(value), "string");
});

void test("a key's id names who has it", () => {
  assert.deepEqual(KeyPlace.parseKeyId("r12.7"), { scope: "r12", number: 7 });
  assert.equal(KeyPlace.formatKeyId({ scope: "a5", number: 7 }), "a5.7");
  for (const text of [
    "",
    "r12",
    "12.7",
    "x1.1",
    "r0.1",
    "r1.0",
    "r01.1",
    "r1.1.1",
    "r1.1 ",
    "r1.-1",
  ])
    assert.equal(KeyPlace.parseKeyId(text), undefined, text);
});

void test("a slash at a path's end is its own, and no wildcard takes it", () => {
  const takes = (pattern: string, path: string): boolean => {
    const place = KeyPlace.readPlace({
      ...GIVEN,
      calls: [{ name: "x", method: "GET", path: pattern }],
    });
    if (typeof place === "string") throw new Error(place);
    const { hosts, headers } = place;
    return KeyPlace.judge(place, {
      host: hosts[0] ?? "",
      method: "GET",
      path,
      headers: headers.slice(0, 1),
    }).may;
  };
  assert.deepEqual(
    [
      ["/a/", "/a/"],
      ["/*/", "/a/"],
      ["/a/", "/a"],
      ["/a", "/a/"],
      ["/a/*", "/a/"],
      ["/a/**", "/a/b/"],
      ["/a/", "/a//"],
      ["/a/", "/a%2f"],
    ].map(([pattern = "", path = ""]) => takes(pattern, path)),
    [true, true, false, false, false, false, false, false],
  );
});

void test("a box is bound to the key, its hosts and its headers, in any order", () => {
  const place = {
    hosts: ["b.example.com", "a.example.com"],
    headers: [BEARER],
  };
  const context = KeyPlace.boxContext("r12.7", place);
  assert.equal(
    context,
    "key r12.7 a.example.com,b.example.com authorization:bearer",
  );
  assert.equal(
    KeyPlace.boxContext("r12.7", { ...place, hosts: place.hosts.toReversed() }),
    context,
  );
  assert.notEqual(KeyPlace.boxContext("r12.8", place), context);
  assert.notEqual(
    KeyPlace.boxContext("r12.7", { ...place, hosts: ["a.example.com"] }),
    context,
  );
  assert.notEqual(
    KeyPlace.boxContext("r12.7", {
      ...place,
      headers: [{ header: "x-key", how: "bare" }],
    }),
    context,
  );
});

void test("the key goes only in its own header, wherever else its stand-in was put", () => {
  const path = "/client/v4/accounts/1/workers/scripts/maps";
  const at = (...headers: KeyPlace.Header[]): KeyPlace.Verdict =>
    KeyPlace.judge(PLACE, { host: HOST, method: "PUT", path, headers });
  const no = { may: false, why: "header" };
  assert.deepEqual(at(BEARER), { may: true, call: "deploy" });
  assert.deepEqual(at(), no);
  assert.deepEqual(at({ header: "x-note", how: "bare" }), no);
  assert.deepEqual(at(BEARER, { header: "x-note", how: "bare" }), no);
  assert.deepEqual(at({ header: "authorization", how: "basic" }), no);
});

void test("an escaped slash goes only when both ways of reading it are named", () => {
  const npm = (...paths: string[]): KeyPlace.Verdict =>
    KeyPlace.judge(
      placeOf({
        ...GIVEN,
        calls: paths.map((path) => ({ name: "read", method: "GET", path })),
      }),
      { host: HOST, method: "GET", path: "/@scope%2fname", headers: [BEARER] },
    );
  assert.deepEqual(npm("/*", "/*/*"), { may: true, call: "read" });
  assert.deepEqual(npm("/*"), { may: false, why: "path" });
  assert.deepEqual(npm("/*/*"), { may: false, why: "path" });
});

void test("what narrows a place, and what widens it", () => {
  const within = (next: object, held: object = {}): boolean =>
    KeyPlace.isWithin(
      placeOf({ ...GIVEN, ...held }),
      placeOf({ ...GIVEN, ...next }),
    );
  const calls = (method: string, ...paths: string[]) => ({
    calls: paths.map((path) => ({ name: "x", method, path })),
  });
  assert.equal(within({}), true);
  assert.equal(
    within(calls("GET", "/client/v4/accounts/1/workers/scripts")),
    true,
  );
  assert.equal(
    within(calls("GET", "/client/v4/accounts/*/workers/scripts/**")),
    true,
  );
  assert.equal(within({}, { calls: null }), true);
  assert.equal(within({ calls: null }), false);
  assert.equal(within({ hosts: [HOST, "a.example.com"] }), false);
  assert.equal(within({ headers: [{ header: "x-key", how: "bare" }] }), false);
  assert.equal(
    within(calls("DELETE", "/client/v4/accounts/*/workers/scripts/*")),
    false,
  );
  assert.equal(within(calls("GET", "/client/v4/accounts/**")), false);
  assert.equal(
    within(calls("PUT", "/client/v4/accounts/*/workers/scripts/**")),
    false,
  );
  assert.equal(
    within(calls("PUT", "/client/v4/accounts/*/*/scripts/*")),
    false,
  );
  assert.equal(within(calls("GET", "/a/**"), calls("GET", "/a/*")), false);
  assert.equal(within(calls("GET", "/a/*"), calls("GET", "/a/**")), true);
  assert.equal(within(calls("GET", "/a/*"), calls("GET", "/a/b")), false);
  // `**` takes zero segments too, so /a/*/** doesn't cover /a/**, which takes /a; /** and /a/** do.
  assert.equal(within(calls("GET", "/a/**"), calls("GET", "/a/*/**")), false);
  assert.equal(within(calls("GET", "/a"), calls("GET", "/a/**")), true);
  assert.equal(within(calls("GET", "/a/**"), calls("GET", "/**")), true);
  assert.equal(within(calls("GET", "/a/b/**"), calls("GET", "/a/**")), true);
});
