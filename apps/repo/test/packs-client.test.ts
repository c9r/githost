// The packs client against the pack aspect's git fixtures (test/fixtures/packs/), over a fake
// RepoService: the client must send each fixture's request (its path, git's claim as the bearer, the
// framed head and the bytes after it, untouched) and hand back its answer. Refusals are answers, sent
// 200; anything not 2xx is HttpError.

import type { Fetcher, RequestInit } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as PacksClient from "../src/packs/packs-client.ts";
import type {
  FetchHead,
  GitAccess,
  ReceiveHead,
  RefsRequest,
} from "../src/packs/packs.ts";
import fetchEngine from "./fixtures/packs/fetch-engine.json" with { type: "json" };
import fetchGrantPending from "./fixtures/packs/fetch-grant-pending.json" with { type: "json" };
import fetchGrantStale from "./fixtures/packs/fetch-grant-stale.json" with { type: "json" };
import fetchRefusedAuth from "./fixtures/packs/fetch-refused-auth.json" with { type: "json" };
import fetchRefused from "./fixtures/packs/fetch-refused.json" with { type: "json" };
import fetchStream from "./fixtures/packs/fetch-stream.json" with { type: "json" };
import receiveGrantPending from "./fixtures/packs/receive-grant-pending.json" with { type: "json" };
import receiveGrantStale from "./fixtures/packs/receive-grant-stale.json" with { type: "json" };
import receiveOk from "./fixtures/packs/receive-ok.json" with { type: "json" };
import receiveForbidden from "./fixtures/packs/receive-refused-forbidden.json" with { type: "json" };
import receiveRefused from "./fixtures/packs/receive-refused.json" with { type: "json" };
import refsAnonymousPrivate from "./fixtures/packs/refs-anonymous-private.json" with { type: "json" };
import refsForbiddenPush from "./fixtures/packs/refs-forbidden-push.json" with { type: "json" };
import refsGrantPending from "./fixtures/packs/refs-grant-pending.json" with { type: "json" };
import refsGrantStale from "./fixtures/packs/refs-grant-stale.json" with { type: "json" };
import refsNotFound from "./fixtures/packs/refs-not-found.json" with { type: "json" };
import refsReceiveV0 from "./fixtures/packs/refs-receive-v0.json" with { type: "json" };
import refsUnborn from "./fixtures/packs/refs-unborn.json" with { type: "json" };
import refsUploadV2 from "./fixtures/packs/refs-upload-v2.json" with { type: "json" };

const CLAIM = "git-service-claim";

interface RefsFixture {
  readonly call: string;
  readonly request: RefsRequest;
  readonly response: unknown;
}

interface StreamFixture<H> {
  readonly call: string;
  readonly request: { readonly head: H; readonly body: string | null };
  /** NDJSON lines in order; a string is the raw bytes that follow. */
  readonly response: readonly unknown[];
}

/** What the fake RepoService saw. */
interface Sent {
  path: string;
  method: string;
  authorization: string | null;
  body: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The bytes a stream fixture's answer is on the wire: each line as NDJSON, each string raw. */
function answerBytes(response: readonly unknown[]): Uint8Array {
  return concat(
    response.map((line) =>
      encoder.encode(
        typeof line === "string" ? line : JSON.stringify(line) + "\n",
      ),
    ),
  );
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

async function readAll(
  stream: ReadableStream<Uint8Array> | null,
): Promise<Uint8Array> {
  if (stream === null) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read())
    parts.push(next.value);
  return concat(parts);
}

function bytesOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

/** A RepoService that answers every call with `status` and `body`, recording what it was sent. */
function fakeRepoService(
  sent: Sent[],
  status: number,
  body: Uint8Array,
  contentType: string,
): Fetcher {
  async function fetch(input: string, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    sent.push({
      path: new URL(request.url).pathname,
      method: request.method,
      authorization: request.headers.get("authorization"),
      body: await readAll(request.body),
    });
    return new Response(body, {
      status,
      headers: { "content-type": contentType },
    });
  }
  return {
    fetch,
    connect() {
      throw new Error("RepoService takes no sockets");
    },
  };
}

function access(
  sent: Sent[],
  status: number,
  body: Uint8Array,
  type: string,
): GitAccess {
  return {
    RepoService: fakeRepoService(sent, status, body, type),
    claim: CLAIM,
  };
}

/** A framed body's JSON head and what follows it. */
function unframe(body: Uint8Array): { head: unknown; rest: string } {
  const length = new DataView(body.buffer, body.byteOffset).getUint32(0);
  return {
    head: JSON.parse(decoder.decode(body.subarray(4, 4 + length))),
    rest: decoder.decode(body.subarray(4 + length)),
  };
}

/** A fixture's protocol, as packs.ts types it (JSON's is a number). */
function protocol(p: number): 0 | 2 {
  if (p === 0 || p === 2) return p;
  throw new Error(`protocol ${p}`);
}

function service(s: string): RefsRequest["service"] {
  if (s === "upload-pack" || s === "receive-pack") return s;
  throw new Error(`service ${s}`);
}

function refsRequest(
  r: Omit<RefsRequest, "protocol" | "service"> & {
    protocol: number;
    service: string;
  },
): RefsRequest {
  return { ...r, protocol: protocol(r.protocol), service: service(r.service) };
}

function fetchHead(
  h: Omit<FetchHead, "protocol"> & { protocol: number },
): FetchHead {
  return { ...h, protocol: protocol(h.protocol) };
}

const REFS: readonly RefsFixture[] = [
  refsUploadV2,
  refsReceiveV0,
  refsUnborn,
  refsNotFound,
  refsAnonymousPrivate,
  refsForbiddenPush,
  refsGrantStale,
  refsGrantPending,
].map((f): RefsFixture => ({ ...f, request: refsRequest(f.request) }));

describe("the packs client's refs", () => {
  for (const f of REFS)
    it(`${f.call}: ${JSON.stringify(f.response).slice(0, 60)}`, async () => {
      const sent: Sent[] = [];
      const got = await PacksClient.refs(
        access(
          sent,
          200,
          encoder.encode(JSON.stringify(f.response)),
          "application/json",
        ),
        f.request,
      );
      expect(got).toEqual(f.response);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.path).toBe("/git/refs");
      expect(sent[0]?.method).toBe("POST");
      expect(sent[0]?.authorization).toBe("Bearer " + CLAIM);
      expect(JSON.parse(decoder.decode(sent[0]?.body))).toEqual(f.request);
    });

  it("throws any other failure as HttpError", async () => {
    const error = { type: "unavailable", message: "the engine is down" };
    await expect(
      PacksClient.refs(
        access(
          [],
          503,
          encoder.encode(JSON.stringify(error)),
          "application/json",
        ),
        refsRequest(refsUploadV2.request),
      ),
    ).rejects.toEqual(new HttpError({ status: 503, ...error }));
  });
});

const FETCHES: readonly StreamFixture<FetchHead>[] = [
  fetchStream,
  fetchEngine,
  fetchRefused,
  fetchRefusedAuth,
  fetchGrantStale,
  fetchGrantPending,
].map((f) => ({
  ...f,
  request: { ...f.request, head: fetchHead(f.request.head) },
}));

const RECEIVES: readonly StreamFixture<ReceiveHead>[] = [
  receiveOk,
  receiveRefused,
  receiveForbidden,
  receiveGrantStale,
  receiveGrantPending,
];

describe("the packs client's fetch and receive", () => {
  for (const f of FETCHES)
    it(`${f.call}: ${JSON.stringify(f.response[0]).slice(0, 60)}`, async () => {
      const sent: Sent[] = [];
      const answer = answerBytes(f.response);
      const stream = await PacksClient.fetch(
        access(sent, 200, answer, "application/x-ndjson"),
        f.request.head,
        bytesOf(f.request.body ?? ""),
      );
      expect(await readAll(stream)).toEqual(answer);
      expect(sent[0]?.path).toBe("/git/fetch");
      expect(sent[0]?.authorization).toBe("Bearer " + CLAIM);
      expect(unframe(sent[0]?.body ?? new Uint8Array(0))).toEqual({
        head: f.request.head,
        rest: f.request.body ?? "",
      });
    });

  for (const f of RECEIVES)
    it(`${f.call}: ${JSON.stringify(f.response[0]).slice(0, 60)}`, async () => {
      const sent: Sent[] = [];
      const answer = answerBytes(f.response);
      const stream = await PacksClient.receive(
        access(sent, 200, answer, "application/x-ndjson"),
        f.request.head,
        f.request.body === null ? null : bytesOf(f.request.body),
      );
      expect(await readAll(stream)).toEqual(answer);
      expect(sent[0]?.path).toBe("/git/receive");
      expect(unframe(sent[0]?.body ?? new Uint8Array(0))).toEqual({
        head: f.request.head,
        rest: f.request.body ?? "",
      });
    });

  it("frames a delete-only push with no pack", async () => {
    const sent: Sent[] = [];
    const head = receiveOk.request.head;
    await readAll(
      await PacksClient.receive(
        access(
          sent,
          200,
          answerBytes(receiveOk.response),
          "application/x-ndjson",
        ),
        head,
        null,
      ),
    );
    expect(unframe(sent[0]?.body ?? new Uint8Array(0))).toEqual({
      head,
      rest: "",
    });
  });

  it("throws a client's stream failing mid-pack as that failure", async () => {
    const aborted = new Error("the client hung up");
    const pack = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("half a pack"));
      },
      pull(controller) {
        controller.error(aborted);
      },
    });
    await expect(
      PacksClient.receive(
        access(
          [],
          200,
          answerBytes(receiveOk.response),
          "application/x-ndjson",
        ),
        receiveOk.request.head,
        pack,
      ),
    ).rejects.toBe(aborted);
  });

  it("throws any other failure as HttpError", async () => {
    const error = { type: "unavailable", message: "the engine is down" };
    await expect(
      PacksClient.fetch(
        access(
          [],
          503,
          encoder.encode(JSON.stringify(error)),
          "application/json",
        ),
        fetchHead(fetchStream.request.head),
        bytesOf("x"),
      ),
    ).rejects.toEqual(new HttpError({ status: 503, ...error }));
  });
});
