// /internal/ is the native engine's and runner's door only where they run as processes on
// loopback (no EngineDomain binding). With the binding, as in production, it is no route at all:
// 404, never a page (githost.ai's deploy check found it answering 200).
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { envWith } from "./env-with";

const bound: {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
} = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: () => Promise.resolve(new Response("engine", { status: 200 })),
  }),
} as unknown as NonNullable<Env["EngineDomain"]>;

describe("/internal/ with the EngineDomain binding", () => {
  for (const path of [
    "/internal/",
    "/internal/packs/r1/a.pack",
    "/internal/search/r1/1.seg",
  ])
    it(`GET ${path} is 404`, async () => {
      const res = await worker.fetch(
        new Request(`http://h${path}`),
        envWith({ EngineDomain: bound }),
        createExecutionContext(),
      );
      expect(res.status).toBe(404);
      await res.arrayBuffer();
    });

  it("without the binding, /internal/ is the native processes' door (refused without credentials)", async () => {
    const res = await worker.fetch(
      new Request("http://h/internal/packs/r1/a.pack"),
      env,
      createExecutionContext(),
    );
    await res.arrayBuffer();
    expect([401, 403]).toContain(res.status);
  });
});
