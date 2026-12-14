// The request-body cap (src/limits.ts MAX_REQUEST_BODY): with STRICT=1, a request that declares
// a body over 100 MB is refused with 413 before any of it is read, as Cloudflare's edge refuses it
// in production. Locally, acceptance:serve runs workerd on $PORT with no front, so this check in the
// gateway is the only cap; without STRICT, local serve takes larger bodies (the battery's single
// large push).
import type { IncomingRequestCfProperties } from "@cloudflare/workers-types";
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { MAX_REQUEST_BODY } from "../src/limits";

/** A body that records whether anything pulled from it. */
function watched(): { body: ReadableStream<Uint8Array>; read: () => boolean } {
  let pulled = false;
  // highWaterMark 0: the stream pulls only when a reader asks, never to fill its own queue.
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        pulled = true;
        c.enqueue(new Uint8Array(1024));
      },
    },
    { highWaterMark: 0 },
  );
  return { body, read: () => pulled };
}

/** A request declaring `length` bytes, its body unread so far. */
function declaring(path: string, length: number) {
  const w = watched();
  // Typed as the runtime hands it to fetch: an incoming request, with its cf properties.
  const req = new Request<unknown, IncomingRequestCfProperties>(
    `http://h${path}`,
    {
      method: "POST",
      headers: {
        "content-length": String(length),
        "content-type": "application/x-git-receive-pack-request",
      },
      body: w.body,
    },
  );
  return { req, read: w.read };
}

describe("request-body cap", () => {
  for (const path of ["/acceptance/demo.git/git-receive-pack", "/api/repos"])
    it(`STRICT=1: ${path} over the cap is 413, its body never read`, async () => {
      const { req, read } = declaring(path, MAX_REQUEST_BODY + 1);
      const res = await worker.fetch(
        req,
        { ...env, STRICT: "1" },
        createExecutionContext(),
      );
      expect(res.status).toBe(413);
      expect(await res.text()).toContain(String(MAX_REQUEST_BODY));
      expect(read()).toBe(false);
    });

  it("STRICT=1: a body at the cap is not refused for its size", async () => {
    const { req } = declaring("/api/repos", MAX_REQUEST_BODY);
    const res = await worker.fetch(
      req,
      { ...env, STRICT: "1" },
      createExecutionContext(),
    );
    expect(res.status).not.toBe(413);
  });

  it("without STRICT, a body over the cap is not refused for its size", async () => {
    const { req } = declaring("/api/repos", MAX_REQUEST_BODY + 1);
    const res = await worker.fetch(
      req,
      { ...env, STRICT: "0" },
      createExecutionContext(),
    );
    expect(res.status).not.toBe(413);
  });
});
