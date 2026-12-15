// The client: a 200 that is an answer passes as it is; anything else is a call that didn't run.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { judge, register, type HooksService } from "../src/client.ts";

const BUNDLE = { key: "r", bundle: "b", code: "" };

function service(
  answer: (path: string, body: unknown) => Response | Promise<Response>,
): HooksService & { paths: string[] } {
  const paths: string[] = [];
  return {
    paths,
    fetch: async (input, init) => {
      const url = new URL(input);
      paths.push(url.pathname);
      return answer(url.pathname, JSON.parse(init.body));
    },
  };
}

void describe("the hooks client", () => {
  void it("posts to its route and passes an answer through", async () => {
    const s = service(() =>
      Response.json({ ran: true, result: { hooks: [] }, ms: 3 }),
    );
    deepStrictEqual(await register(s, BUNDLE), {
      ran: true,
      result: { hooks: [] },
      ms: 3,
    });
    deepStrictEqual(s.paths, ["/register"]);
  });

  void it("says why a call didn't run as it was told", async () => {
    const off = {
      ran: false,
      why: "timeout",
      message: "the hook ran past its wall clock",
      ms: 5000,
    };
    deepStrictEqual(
      await judge(
        service(() => Response.json(off)),
        {
          ...BUNDLE,
          input: { pusher: { name: "a", kind: "user" }, refs: [] },
        },
      ),
      off,
    );
  });

  void it("makes a non-answer, an error status or a failed transport a call that threw", async () => {
    const input = {
      ...BUNDLE,
      input: { pusher: { name: "a", kind: "user" }, refs: [] },
    };
    for (const s of [
      service(() => Response.json({ nonsense: true })),
      service(() => Response.json({ message: "bad" }, { status: 400 })),
      service(() => Promise.reject(new Error("connection reset"))),
    ]) {
      const a = await judge(s, input);
      strictEqual(a.ran ? "ran" : a.why, "threw");
    }
  });
});
