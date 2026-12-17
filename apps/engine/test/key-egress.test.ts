// A container's call with a stand-in in it (key-egress.ts, key-swap.ts, stand-in.ts): what goes out, what's
// refused, and that the key is in nothing that comes back.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as KeyEgress from "../src/key-egress.ts";
import * as KeyPlace from "@githost/lib/key-place";
import { sealBox } from "@githost/lib/sealed-box";
import { x25519Ring } from "../../../config/keys.ts";
import * as StandIn from "../src/stand-in.ts";

const REAL = "cfut_made-up.real/key+0123456789";
const OTHER = "made-up-second-key-value";
const ONE = "stand-in-for-the-first-key";
const TWO = "stand-in-for-the-second-key";
const HOST = "api.example.com";

const ring = x25519Ring("k1");
const PLACE: KeyPlace.Place = {
  hosts: [HOST],
  headers: [
    { header: "authorization", how: "bearer" },
    { header: "authorization", how: "basic" },
    { header: "x-second", how: "bare" },
  ],
  calls: [
    { name: "me", method: "GET", path: "/v1/me" },
    { name: "item", method: "GET", path: "/v1/items/*" },
    { name: "publish", method: "PUT", path: "/*" },
    { name: "publish scoped", method: "PUT", path: "/*/*" },
    { name: "upload", method: "POST", path: "/v1/up/**" },
  ],
};
const sealed = (key: string, place: KeyPlace.Place = PLACE): Promise<string> =>
  sealBox(
    JSON.stringify(ring.public),
    KeyPlace.boxContext(key, place),
    key === "k1" ? REAL : OTHER,
  );

/** As the keys' keeper answers. */
async function keeper(q: KeyEgress.Question): Promise<KeyEgress.Answer> {
  const verdict = KeyPlace.judge(PLACE, q);
  return verdict.may
    ? { may: true, box: await sealed(q.key), where: PLACE }
    : { may: false, message: "this key may not: " + verdict.why };
}

interface Went {
  readonly sent: Request[];
  readonly asked: string[];
  readonly response: Response;
}

async function call(
  path: string,
  init: RequestInit & { readonly headers?: Record<string, string> } = {},
  over: Partial<KeyEgress.Egress> = {},
  answer = new Response("ok"),
): Promise<Went> {
  const sent: Request[] = [];
  const asked: string[] = [];
  const response = await KeyEgress.keyEgress(
    new Request("https://" + HOST + path, init),
    {
      who: "agent 7",
      host: HOST,
      standIns: [
        { key: "k1", standIn: ONE },
        { key: "k2", standIn: TWO },
      ],
      sized: () => new TransformStream(),
      opens: JSON.stringify(ring.ring),
      ask: (question) => {
        asked.push(question.key);
        return keeper(question);
      },
      send: (request) => {
        sent.push(request);
        return Promise.resolve(answer);
      },
      ...over,
    },
  );
  return { sent, asked, response };
}

const bearer = { authorization: "Bearer " + ONE };
const basic = (text: string) => ({ authorization: "Basic " + btoa(text) });

// Node asks for `duplex` with a body that streams; workerd, where this runs, doesn't.
const NodeRequest = globalThis.Request;
globalThis.Request = class extends NodeRequest {
  constructor(input: string | URL | Request, init?: RequestInit) {
    super(input, Object.assign({ duplex: "half" }, init));
  }
};

void describe("a call with a stand-in", () => {
  void it("goes out with the key, in each way a program writes it", async () => {
    for (const [headers, want] of [
      [bearer, "Bearer " + REAL],
      [{ authorization: "token " + ONE }, "token " + REAL],
      [
        basic("x-access-token:" + ONE),
        "Basic " + btoa("x-access-token:" + REAL),
      ],
      [basic(ONE + ":"), "Basic " + btoa(REAL + ":")],
    ] as const) {
      const { sent, asked } = await call("/v1/me?a=1", { headers });
      assert.equal(sent[0]?.headers.get("authorization"), want);
      assert.equal(sent[0].url, "https://api.example.com/v1/me?a=1");
      assert.deepEqual(asked, ["k1"]);
    }
  });

  void it("keeps the program's other headers and body, and not the connection's", async () => {
    const { sent } = await call("/v1/up/a/b", {
      method: "POST",
      body: "body " + ONE,
      headers: {
        ...bearer,
        "x-mine": "1",
        "cf-connecting-ip": "1.2.3.4",
        "x-forwarded-host": "elsewhere.example",
      },
    });
    assert.equal(sent[0]?.headers.get("x-mine"), "1");
    assert.equal(sent[0].headers.get("cf-connecting-ip"), null);
    assert.equal(sent[0].headers.get("x-forwarded-host"), null);
    assert.equal(await sent[0].text(), "body " + ONE, "never in the body");
  });

  void it("may use two keys, asking once for each", async () => {
    const { sent, asked } = await call("/v1/me", {
      headers: { ...bearer, "x-second": TWO },
    });
    assert.deepEqual(asked, ["k1", "k2"]);
    assert.equal(sent[0]?.headers.get("x-second"), OTHER);
  });

  void it("goes on as it was, asking nothing, when no stand-in is a whole credential", async () => {
    for (const headers of [
      {},
      { authorization: "Bearer mine" },
      { authorization: "Bearer " + ONE + "x" },
      { authorization: "Bearer " + ONE + ", Bearer mine" },
      { "x-note": "see " + ONE },
    ]) {
      const { sent, asked } = await call("/anything//at%2fall", { headers });
      assert.deepEqual(asked, []);
      assert.equal(sent.length, 1);
      assert.equal(
        sent[0]?.headers.get("authorization"),
        new Headers(headers).get("authorization"),
      );
    }
  });
});

void describe("a call refused", () => {
  const cases: (readonly [
    string,
    string,
    RequestInit & { readonly headers?: Record<string, string> },
  ])[] = [
    ["a path that isn't named", "/v1/tokens", { headers: bearer }],
    [
      "a method that isn't named",
      "/v1/me",
      { method: "DELETE", headers: bearer },
    ],
    [
      "a header the key doesn't go in",
      "/v1/me",
      { headers: { "x-echo": ONE } },
    ],
    [
      "the right header, another way",
      "/v1/me",
      { headers: { authorization: ONE } },
    ],
    ["an empty segment", "/v1/up//x", { method: "POST", headers: bearer }],
    ["a hidden slash that isn't named", "/v1/items/a%2fb", { headers: bearer }],
    ["a hidden climb", "/v1/items/..%2f..%2fv1%2ftokens", { headers: bearer }],
    ["a twice hidden slash", "/v1/items/a%252fb", { headers: bearer }],
    [
      "another method named in a header",
      "/v1/me",
      { headers: { ...bearer, "x-http-method-override": "POST" } },
    ],
    [
      "another path named in a header",
      "/v1/me",
      { headers: { ...bearer, "x-original-url": "/v1/tokens" } },
    ],
    [
      "a change of protocol",
      "/v1/me",
      { headers: { ...bearer, upgrade: "websocket" } },
    ],
  ];
  cases.push([
    "a method named in the query",
    "/v1/me?a=1&_Method=DELETE",
    { headers: bearer },
  ]);
  for (const [name, path, init] of cases)
    void it(name, async () => {
      const { sent, response } = await call(path, init);
      assert.equal(response.status, 403);
      assert.equal(sent.length, 0);
      const text = await response.text();
      assert.match(text, /githost: /);
      assert.ok(!text.includes(REAL));
    });

  void it("a Host that isn't the one it answers for, stand-in or not", async () => {
    const { sent, asked, response } = await call(
      "/v1/me",
      { headers: bearer },
      { host: "other.example.com" },
    );
    assert.equal(response.status, 421);
    assert.deepEqual([sent.length, asked.length], [0, 0]);
  });

  void it("with githost's own words when the key was taken away, at the next call", async () => {
    let may = true;
    const ask: KeyEgress.Egress["ask"] = (question) =>
      may
        ? keeper(question)
        : Promise.resolve({
            may: false,
            message: "CLOUDFLARE_API_TOKEN was removed",
          });
    const first = await call("/v1/me", { headers: bearer }, { ask });
    may = false;
    const second = await call("/v1/me", { headers: bearer }, { ask });
    assert.deepEqual([first.sent.length, second.sent.length], [1, 0]);
    assert.match(await second.response.text(), /was removed/);
  });

  void it("when the row says it goes here and its box doesn't", async () => {
    const elsewhere = { ...PLACE, hosts: ["elsewhere.example.com"] };
    for (const where of [PLACE, elsewhere]) {
      const { sent, response } = await call(
        "/v1/me",
        { headers: bearer },
        {
          ask: async () => ({
            may: true,
            box: await sealed("k1", elsewhere),
            where,
          }),
        },
      );
      assert.equal(response.status, 403);
      assert.equal(sent.length, 0);
    }
  });

  void it("to be tried again, when githost doesn't answer", async () => {
    const { sent, response } = await call(
      "/v1/me",
      { headers: bearer },
      { ask: () => Promise.reject(new Error("away")) },
    );
    assert.equal(response.status, 503);
    assert.equal(sent.length, 0);
  });
});

void describe("npm's scoped packages", () => {
  void it("publish when both readings of their path are named", async () => {
    const { sent } = await call("/@scope%2fpkg", {
      method: "PUT",
      headers: bearer,
    });
    assert.equal(new URL(sent[0]?.url ?? "").pathname, "/@scope%2fpkg");
  });
});

void describe("what comes back", () => {
  void it("doesn't have the key, however a service commonly writes it", async () => {
    const body = [
      REAL,
      btoa(REAL),
      btoa("u:" + REAL),
      btoa("us:" + REAL),
      btoa("x" + REAL + "yz"),
      encodeURIComponent(REAL),
      REAL.replaceAll("/", "\\/"),
      Buffer.from(REAL).toString("hex"),
      Buffer.from("ab" + REAL).toString("base64url"),
    ].join("\n");
    const { response } = await call(
      "/v1/me",
      { headers: bearer },
      {},
      new Response(body, { headers: { "x-you-sent": "Bearer " + REAL } }),
    );
    const lines = (await response.text()).split("\n");
    for (const line of lines) {
      assert.match(line, /\*{20}/);
      assert.ok(!Buffer.from(line, "base64").toString("latin1").includes(REAL));
    }
    assert.equal(
      response.headers.get("x-you-sent"),
      "Bearer " + "*".repeat(REAL.length),
    );
  });
});

void describe("a stand-in", () => {
  const shape: StandIn.Shape = {
    prefix: "sk-ant-api03-",
    length: 108,
    alphabet: "base64url",
  };
  void it("looks like its key, says what it is, and is the caller's own", async () => {
    const key = await StandIn.standInKey("made-up");
    const one = await StandIn.standInOf(key, "agent/7", "k1", shape);
    assert.match(one, /^sk-ant-api03-githostStandIn[A-Za-z0-9_-]{81}$/);
    assert.equal(await StandIn.standInOf(key, "agent/7", "k1", shape), one);
    const others = [
      await StandIn.standInOf(key, "agent/8", "k1", shape),
      await StandIn.standInOf(key, "job/7", "k1", shape),
      await StandIn.standInOf(key, "agent/7", "k2", shape),
      await StandIn.standInOf(
        await StandIn.standInKey("another"),
        "agent/7",
        "k1",
        shape,
      ),
    ];
    assert.equal(new Set([one, ...others]).size, 5);
  });
  void it("keeps to a short kind's characters", async () => {
    const key = await StandIn.standInKey("made-up");
    const of = (s: StandIn.Shape) => StandIn.standInOf(key, "agent/7", "k", s);
    assert.match(
      await of({ prefix: "", length: 32, alphabet: "hex" }),
      /^[0-9a-f]{32}$/,
    );
    assert.match(
      await of({ prefix: "", length: 40, alphabet: "base62" }),
      /^githostStandIn[A-Za-z0-9]{26}$/,
    );
    await assert.rejects(of({ prefix: "abc", length: 12, alphabet: "hex" }));
  });
});

void describe("egressSend", () => {
  void it("asks the runtime to leave the answer compressed, so hidden.ts gets what the origin sent", async () => {
    // Measured on Cloudflare: without this the edge decodes gzip/br on the way in, and the body reaches
    // hidden.ts already decoded (with a stale header locally), which it then refuses. The option takes
    // effect only on the fetch call, so a send that drops it must fail here.
    const seen: Record<string, unknown>[] = [];
    const real = globalThis.fetch;
    // oxlint-disable-next-line typescript/no-unnecessary-type-assertion
    globalThis.fetch = ((_input: unknown, init?: unknown) => {
      seen.push((init ?? {}) as Record<string, unknown>);
      return Promise.resolve(new Response("ok"));
    }) as typeof fetch;
    try {
      await KeyEgress.egressSend(new Request("https://api.example.com/v1/me"));
    } finally {
      globalThis.fetch = real;
    }
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.encodeResponseBody, "manual");
  });
});

void describe("a key restored from a backup (program#364)", () => {
  void it("opens under the id it was sealed under, when the keeper names it, and under no other", async () => {
    const restored = async (
      q: KeyEgress.Question,
      sealedAs: string | undefined,
    ): Promise<KeyEgress.Answer> => ({
      may: true,
      // Sealed in the repository the backup was taken of, as k1 there.
      box: await sealed("k1"),
      where: PLACE,
      ...(sealedAs === undefined ? {} : { sealedAs }),
    });
    const withK2 = { standIns: [{ key: "k2", standIn: TWO }] };
    const two = { authorization: "Bearer " + TWO };
    const opened = await call(
      "/v1/me",
      { headers: two },
      {
        ...withK2,
        ask: (q) => restored(q, "k1"),
      },
    );
    assert.equal(
      opened.sent[0]?.headers.get("authorization"),
      "Bearer " + REAL,
    );
    const unnamed = await call(
      "/v1/me",
      { headers: two },
      {
        ...withK2,
        ask: (q) => restored(q, undefined),
      },
    );
    assert.equal(unnamed.sent.length, 0);
  });
});
