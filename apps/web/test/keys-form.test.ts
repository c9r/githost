// The Keys pages' forms (src/lib/keys-form.ts): a place as typed, what's wrong beside its field, and
// that no words here ever hold a key.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  EMPTY_KEY,
  PASTE_AGAIN,
  firstProblem,
  nameProblem,
  readKey,
  readTyped,
  readUntil,
  readWhere,
  refusal,
  samePlace,
  typedOf,
} from "../src/lib/keys-form.ts";

const form = (fields: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const bearer = { header: "authorization", how: "bearer" } as const;

void test("a place as typed: the address from a pasted URL, the header, and each request", () => {
  const typed = {
    ...EMPTY_KEY,
    hosts: "https://API.Example.com/v1/",
    requests: "get /v1/deliveries/**\n\n POST  /v1/pins ",
  };
  deepStrictEqual(readWhere(typed), {
    place: {
      hosts: ["api.example.com"],
      headers: [bearer],
      calls: [
        {
          name: "GET /v1/deliveries/**",
          method: "GET",
          path: "/v1/deliveries/**",
        },
        { name: "POST /v1/pins", method: "POST", path: "/v1/pins" },
      ],
    },
  });
  deepStrictEqual(
    readWhere({ ...typed, any: true, how: "header", header: "X-Api-Key" }),
    {
      place: {
        hosts: ["api.example.com"],
        headers: [{ header: "x-api-key", how: "bare" }],
        calls: null,
      },
    },
  );
});

void test("what's wrong is said by field, every field at once", () => {
  const problemsOf = (over: Partial<typeof EMPTY_KEY>) => {
    const r = readWhere({
      ...EMPTY_KEY,
      hosts: "api.example.com",
      any: true,
      ...over,
    });
    return "problems" in r ? Object.keys(r.problems) : [];
  };
  deepStrictEqual(problemsOf({}), []);
  for (const hosts of [
    "",
    "localhost",
    "10.0.0.1",
    "*.example.com",
    "api.example.com:8443",
    "http://api.example.com",
    "api.example.com/v1",
  ])
    deepStrictEqual(problemsOf({ hosts }), ["hosts"], hosts);
  deepStrictEqual(problemsOf({ how: "header" }), ["header"]);
  deepStrictEqual(problemsOf({ how: "header", header: "Host" }), ["header"]);
  for (const requests of [
    "",
    "/v1/x",
    "GET v1/x",
    "TRACE /v1/x",
    "GET /v1?x=1",
    "GET /a/../b",
    "GET /a/**/b",
  ])
    deepStrictEqual(
      problemsOf({ any: false, requests }),
      ["requests"],
      requests,
    );
  // Neither "only these" nor "any" chosen, as an ask that named no requests starts.
  deepStrictEqual(problemsOf({ any: null, requests: "GET /v1/x" }), [
    "requests",
  ]);
  deepStrictEqual(
    problemsOf({ hosts: "", how: "header", any: false }).toSorted(),
    ["header", "hosts", "requests"],
  );
});

void test("a saved place goes through the form unchanged, names and all", () => {
  for (const place of [
    {
      hosts: ["a.example.com", "b.example.com"],
      headers: [bearer],
      calls: null,
    },
    {
      hosts: ["registry.example.com"],
      headers: [bearer, { header: "authorization", how: "basic" }],
      calls: [{ name: "deploy", method: "PUT", path: "/scripts/*" }],
    },
    {
      hosts: ["api.example.com"],
      headers: [{ header: "private-token", how: "bearer" }],
      calls: null,
    },
  ] as const) {
    const again = readWhere(typedOf(place), place);
    ok("place" in again);
    deepStrictEqual(again.place, place);
    ok(samePlace(again.place, place));
  }
});

void test("a key is trimmed, and a refusal of one never repeats it", () => {
  deepStrictEqual(readKey(form({ key: "  example-key-1\n" })), {
    key: "example-key-1",
  });
  for (const key of [
    "",
    "two words-made-up",
    "line-one\nline-two",
    "é-made-up",
  ]) {
    const r = readKey(form({ key }));
    ok("problem" in r);
    ok(!/made-up|line-one/.test(r.problem));
  }
  // What a refused form is filled with again has no key in it.
  const typed = readTyped(form({ name: "A_KEY", key: "example-key-1" }));
  ok(!JSON.stringify(typed).includes("example-key-1"));
});

void test("names, dates, and which problem comes first", () => {
  strictEqual(nameProblem("cloud_token1"), undefined);
  for (const bad of ["", "1A", "A-B", "GITHUB_TOKEN", "github_x"])
    ok(nameProblem(bad) !== undefined, bad);
  const now = Date.parse("2026-12-15T12:00:00Z");
  deepStrictEqual(readUntil("", now), { until: null });
  deepStrictEqual(readUntil("2026-12-15", now), {
    until: Date.parse("2026-12-15T23:59:59.999Z"),
  });
  for (const bad of ["2026-12-14", "soon", "2026-13-40"])
    ok("problem" in readUntil(bad, now), bad);
  strictEqual(firstProblem({}), undefined);
  strictEqual(firstProblem({ key: PASTE_AGAIN, requests: "x" }), "requests");
  strictEqual(firstProblem({ key: PASTE_AGAIN }), "key");
});

void test("each refusal lands on its field; one with no words here is said as repo says it", () => {
  const at = { repo: "ines/maps", key: "A_KEY", agent: "ines/builder-7" };
  const field = (type: string | undefined) =>
    Object.keys(refusal({ type, message: "As repo says" }, at))[0];
  strictEqual(field("key-needed"), "key");
  strictEqual(field("name-taken"), "name");
  strictEqual(field("claude-key"), "hosts");
  strictEqual(field("own-address"), "hosts");
  strictEqual(field("agent-stopped"), "agent");
  strictEqual(field("agent-no-access"), "agent");
  deepStrictEqual(refusal({ type: "conflict", message: "As repo says" }, at), {
    form: "As repo says.",
  });
});

void test("a name programs use for something else is refused before anything is sent", () => {
  strictEqual(nameProblem("TIDEWATER_KEY"), undefined);
  strictEqual(nameProblem("NPM_TOKEN"), undefined);
  ok(
    nameProblem("LD_PRELOAD")?.startsWith(
      "A key’s name can’t start with LD_",
    ) === true,
  );
  ok(nameProblem("HTTPS_PROXY")?.includes("_PROXY") === true);
  ok(nameProblem("PATH")?.endsWith("for something else.") === true);
  strictEqual(
    nameProblem("A".repeat(129)),
    "A name has at most 128 characters.",
  );
});
