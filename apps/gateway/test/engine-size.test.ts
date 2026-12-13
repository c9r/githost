// The engine's size by objects and bytes (src/engine-size.ts): the class for a size, the classes from
// ENGINE_CLASS_OBJECTS, how a told size grows, and the local stand-in for the Engine DO across a
// refusal.
import { describe, expect, it } from "vitest";
import {
  BYTES,
  classFor,
  counting,
  ENGINE_CLASSES,
  engineClasses,
  grown,
  localSized,
  MAX_OBJECTS,
  NEEDS_OBJECTS,
  OBJECTS,
  Quiesce,
  restartAfter,
  untilRead,
} from "../src/engine-size";

describe("engine size", () => {
  it("an empty or unknown repository starts the largest class; others the smallest that holds them", () => {
    const of = (objects?: number, bytes?: number) =>
      classFor({ objects, bytes }, ENGINE_CLASSES).instance;
    expect(of()).toBe("standard-2");
    expect(of(0)).toBe("standard-2");
    expect(of(0, 5)).toBe("standard-2");
    expect(of(1)).toBe("basic");
    expect(of(2_000_000)).toBe("basic");
    expect(of(2_000_001)).toBe("standard-1");
    expect(of(12_000_001)).toBe("standard-2");
  });

  it("bytes past a class's disk move a repository of few objects up", () => {
    const of = (objects: number, bytes: number) =>
      classFor({ objects, bytes }, ENGINE_CLASSES).instance;
    expect(of(50_000, 1_500_000_000)).toBe("basic");
    expect(of(50_000, 1_500_000_001)).toBe("standard-1");
    expect(of(50_000, 3_500_000_001)).toBe("standard-2");
    // Both limits hold: many objects in few bytes still need standard-1.
    expect(of(3_000_000, 1_000)).toBe("standard-1");
  });

  it("ENGINE_CLASS_OBJECTS sets the two limits; anything malformed keeps the defaults", () => {
    expect(
      engineClasses({ ENGINE_CLASS_OBJECTS: "20,100" }).map(
        (c) => c.maxObjects,
      ),
    ).toEqual([20, 100, null]);
    expect(
      engineClasses({ ENGINE_CLASS_OBJECTS: "20,100" }).map((c) => c.maxBytes),
    ).toEqual(ENGINE_CLASSES.map((c) => c.maxBytes));
    for (const v of ["", "20", "100,20", "x,y", "-1,5", "0,5"])
      expect(engineClasses({ ENGINE_CLASS_OBJECTS: v })).toBe(ENGINE_CLASSES);
  });

  it("a told size only grows; a malformed header says nothing", () => {
    const h = (o: string, b: string) =>
      new Headers({ [OBJECTS]: o, [BYTES]: b });
    expect(grown({}, h("6", "100"))).toEqual({ objects: 6, bytes: 100 });
    expect(grown({ objects: 33, bytes: 50 }, h("6", "100"))).toEqual({
      objects: 33,
      bytes: 100,
    });
    expect(grown({ objects: 33 }, h("x", "-1"))).toEqual({
      objects: 33,
      bytes: undefined,
    });
  });

  it("locally, a refusal's count holds for the retry, though the retry says the smaller count", async () => {
    const env = { ENGINE_CLASS_OBJECTS: "20,100" };
    const sent: (string | null)[] = [];
    let refuse = true;
    const send = async (_url: string, init: RequestInit): Promise<Response> => {
      const limit = new Headers(init.headers).get(MAX_OBJECTS);
      sent.push(limit);
      if (limit === "20" && refuse) {
        refuse = false;
        return new Response("{}", {
          status: 400,
          headers: { [NEEDS_OBJECTS]: "33" },
        });
      }
      return new Response("{}");
    };
    const push = { headers: { [OBJECTS]: "6" } };
    const repo = `r${Date.now()}`;
    expect(
      (await localSized(env, repo, "http://e/repos/x/receive-pack", push, send))
        .status,
    ).toBe(400);
    expect(
      (await localSized(env, repo, "http://e/repos/x/receive-pack", push, send))
        .status,
    ).toBe(200);
    // basic's 20 for the first, standard-1's 100 for the retry.
    expect(sent).toEqual(["20", "100"]);
    // A new repository (count 0) has no limit: the largest class.
    await localSized(
      env,
      `${repo}-new`,
      "http://e/repos/y/receive-pack",
      { headers: { [OBJECTS]: "0" } },
      send,
    );
    expect(sent.at(-1)).toBeNull();
  });

  it("an engine restarts after half its memory in push bytes: 512 MiB on basic", () => {
    expect(ENGINE_CLASSES.map(restartAfter)).toEqual([
      2 ** 29,
      2 * 2 ** 30,
      3 * 2 ** 30,
    ]);
  });

  it("a stop waits for every call in flight, and only once", () => {
    const q = new Quiesce();
    expect(q.want()).toBe(true);
    q.begin();
    q.begin();
    expect(q.want()).toBe(false);
    expect(q.end()).toBe(false);
    expect(q.end()).toBe(true);
    // Done: the next call to end says nothing.
    q.begin();
    expect(q.end()).toBe(false);
    // A stop that happened on its deadline is forgotten.
    q.begin();
    expect(q.want()).toBe(false);
    q.reset();
    expect(q.end()).toBe(false);
  });

  it("a response's body is in flight until read to the end or cancelled, its length kept", async () => {
    let ended = 0;
    const read = new Response(
      untilRead(new Response("hello").body!, 5, () => ended++),
    );
    expect(ended).toBe(0);
    expect(await read.text()).toBe("hello");
    await new Promise((r) => setTimeout(r, 0));
    expect(ended).toBe(1);
    // Cancelled midway: the pipe notices at the source's next chunk (a stalled engine is the
    // Engine DO's stop deadline's to cut off).
    const endless = untilRead(
      new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(1024));
        },
      }),
      undefined,
      () => ended++,
    );
    const reader = endless.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 50));
    expect(ended).toBe(2);
  });

  it("a push's bytes are counted as they pass", async () => {
    let n = 0;
    const body = counting(
      new Response("x".repeat(1000)).body!,
      (k) => (n += k),
    );
    expect((await new Response(body).text()).length).toBe(1000);
    expect(n).toBe(1000);
  });
});
