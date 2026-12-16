// The door (door.ts): what it sends, what it refuses, and the key taken out of what comes back.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Door from "../src/door.ts";

const KEY = "sk-ant-aab-secret";
const PLACE: Door.Place = {
  origin: "https://api.example",
  // Deliberately loose, so the door's own check of the path is what's tested.
  calls: [["POST", /^\/v1\//]],
  headers: ["accept", "x-app-"],
};

const callTo = (path: string): Door.Call => ({
  who: "agent 7",
  path,
  search: "?beta=true",
  add: { "x-api-key": KEY },
  using: "example-key",
  hide: [KEY],
});

/** A body in exactly these chunks. */
const chunks = (...parts: string[]): ReadableStream =>
  new ReadableStream({
    start(c) {
      for (const part of parts) c.enqueue(new TextEncoder().encode(part));
      c.close();
    },
  });

async function through(
  answer: Response,
  path = "/v1/messages",
  init: RequestInit = {},
): Promise<{ sent: Request[]; response: Response }> {
  const sent: Request[] = [];
  const response = await Door.passOn(
    PLACE,
    new Request("http://gateway.internal/", { method: "POST", ...init }),
    callTo(path),
    (request) => {
      sent.push(request);
      return Promise.resolve(answer);
    },
  );
  return { sent, response };
}

void describe("the door", () => {
  void it("sends the listed headers and the key in its one header, and nothing else of the caller's", async () => {
    const { sent } = await through(new Response("ok"), "/v1/messages", {
      headers: {
        accept: "text/event-stream",
        authorization: "Bearer mine",
        "x-api-key": "mine",
        "x-app-name": "cli",
        "x-other": "no",
      },
    });
    const [request] = sent;
    assert.ok(request !== undefined);
    assert.equal(request.url, "https://api.example/v1/messages?beta=true");
    assert.equal(request.redirect, "manual");
    assert.deepEqual(Object.fromEntries(request.headers), {
      accept: "text/event-stream",
      "accept-encoding": "identity",
      "x-api-key": KEY,
      "x-app-name": "cli",
    });
  });

  void it("refuses a path that would be read another way, and one that isn't listed", async () => {
    for (const path of [
      "/v1/../me",
      "/v1/debug/../../me",
      "/v1/%2e%2e/me",
      "/v1/a b",
      "/v1/a\\b",
      "/v1/a?b",
      "//elsewhere.example/v1/",
      "/me",
    ])
      await assert.rejects(through(new Response("ok"), path), /may go/, path);
  });

  void it("takes the key out of an answer, however it's cut into chunks", async () => {
    const text = `a ${KEY} b sk-ant-aab-sk-ant ${KEY}${KEY} c`;
    const clean = "a [hidden] b sk-ant-aab-sk-ant [hidden][hidden] c";
    for (let size = 1; size <= text.length; size++) {
      const parts: string[] = [];
      for (let at = 0; at < text.length; at += size)
        parts.push(text.slice(at, at + size));
      const { response } = await through(new Response(chunks(...parts)));
      assert.equal(await response.text(), clean, `chunks of ${String(size)}`);
    }
  });

  void it("takes it out of the headers, and keeps the start of a key that never finishes", async () => {
    const { response } = await through(
      new Response(chunks("ends in sk-ant-"), {
        status: 400,
        headers: { location: `https://x.example/?k=${KEY}`, "x-a": "b" },
      }),
    );
    assert.equal(response.status, 400);
    assert.equal(
      response.headers.get("location"),
      "https://x.example/?k=[hidden]",
    );
    assert.equal(response.headers.get("x-a"), "b");
    assert.equal(await response.text(), "ends in sk-ant-");
  });

  void it("passes each chunk of a streamed answer on as it comes", async () => {
    let more: ReadableStreamDefaultController | undefined;
    const body = new ReadableStream({
      start(c) {
        more = c;
      },
    });
    const { response } = await through(new Response(body));
    const reader = response.body?.getReader();
    assert.ok(reader !== undefined && more !== undefined);
    more.enqueue(new TextEncoder().encode("data: one\n\n"));
    const first: { value?: unknown } = await reader.read();
    assert.ok(first.value instanceof Uint8Array);
    assert.equal(new TextDecoder().decode(first.value), "data: one\n\n");
    await reader.cancel();
  });
});
