// A push's pack written to R2 in uniform parts from one pool of buffers per isolate (push-parts.ts,
// program push-via-r2.md): memory bounded by the pool, never by the number of pushes, and every
// buffer back in the pool however a push ends.
import { describe, expect, it } from "vitest";
import {
  BufferPool,
  type PackBucket,
  type PartSink,
  peek,
  stagePack,
  TooLarge,
  writeParts,
} from "../src/git/push-parts.ts";

/** A body of `n` bytes (byte i is i % 251) in pieces of `piece`. */
function body(n: number, piece: number): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= n) {
        c.close();
        return;
      }
      const k = Math.min(piece, n - at);
      c.enqueue(Uint8Array.from({ length: k }, (_, i) => (at + i) % 251));
      at += k;
    },
  });
}

/** A sink keeping copies of what it's given. */
function sink(): PartSink<number> & { got: Uint8Array[] } {
  const got: Uint8Array[] = [];
  return {
    got,
    uploadPart(n, value) {
      got.push(value.slice());
      return Promise.resolve(n);
    },
    whole(value) {
      got.push(value.slice());
      return Promise.resolve();
    },
  };
}

describe("writeParts", () => {
  it("writes uniform parts and a shorter last, byte for byte", async () => {
    const pool = new BufferPool(10, 2);
    const s = sink();
    const out = await writeParts(body(37, 3), s, pool, 10, 1_000);
    expect(out).toEqual({ parts: [1, 2, 3, 4], bytes: 37 });
    expect(s.got.map((p) => p.byteLength)).toEqual([10, 10, 10, 7]);
    const all = Uint8Array.from(s.got.flatMap((p) => [...p]));
    expect([...all]).toEqual(Array.from({ length: 37 }, (_, i) => i % 251));
    expect(pool.available()).toBe(2);
  });

  it("writes an exact multiple with no empty last part", async () => {
    const s = sink();
    const pool = new BufferPool(10, 1);
    await writeParts(body(20, 7), s, pool, 10, 1_000);
    expect(s.got.map((p) => p.byteLength)).toEqual([10, 10]);
  });

  it("never holds more buffers than the pool, however many pushes run", async () => {
    const pool = new BufferPool(10, 3);
    let most = 0;
    const slow: PartSink<number> = {
      async uploadPart(n) {
        most = Math.max(most, 3 - pool.available());
        await new Promise((r) => setTimeout(r, 1));
        return n;
      },
      whole: () => Promise.resolve(),
    };
    const pushes = Array.from({ length: 12 }, () =>
      writeParts(body(45, 4), slow, pool, 10, 1_000),
    );
    const done = await Promise.all(pushes);
    expect(done.every((d) => d.bytes === 45 && d.parts.length === 5)).toBe(
      true,
    );
    expect(pool.made()).toBe(3);
    expect(most).toBeLessThanOrEqual(3);
    expect(pool.available()).toBe(3);
  });

  it("gives every buffer back when the body aborts mid-part", async () => {
    const pool = new BufferPool(10, 6);
    let sent = 0;
    const aborting = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= 15) {
          c.error(new Error("client went away"));
          return;
        }
        c.enqueue(new Uint8Array(5));
        sent += 5;
      },
    });
    await expect(writeParts(aborting, sink(), pool, 10, 1_000)).rejects.toThrow(
      "client went away",
    );
    expect(pool.available()).toBe(6);
  });

  it("gives every buffer back when a put fails", async () => {
    const pool = new BufferPool(10, 6);
    const failing: PartSink<number> = {
      uploadPart: () => Promise.reject(new Error("R2 said no")),
      whole: () => Promise.reject(new Error("R2 said no")),
    };
    await expect(
      writeParts(body(25, 5), failing, pool, 10, 1_000),
    ).rejects.toThrow("R2 said no");
    expect(pool.available()).toBe(6);
  });

  it("refuses a body past the cap, its buffer given back", async () => {
    const pool = new BufferPool(10, 6);
    await expect(
      writeParts(body(35, 5), sink(), pool, 10, 30),
    ).rejects.toBeInstanceOf(TooLarge);
    expect(pool.available()).toBe(6);
  });
});

describe("stagePack", () => {
  /** A bucket that records its calls, and fails part `failPart`. */
  function bucket(failPart = 0): PackBucket<number> & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      put(key, value) {
        calls.push(`put ${key} ${String(value.byteLength)}`);
        return Promise.resolve();
      },
      createMultipartUpload(key) {
        calls.push(`create ${key}`);
        return Promise.resolve({
          uploadPart(n, value) {
            calls.push(`part ${String(n)} ${String(value.byteLength)}`);
            return n === failPart
              ? Promise.reject(new Error("part failed"))
              : Promise.resolve(n);
          },
          complete(parts) {
            calls.push(`complete ${parts.join(",")}`);
            return Promise.resolve();
          },
          abort() {
            calls.push("abort");
            return Promise.resolve();
          },
        });
      },
    };
  }

  it("puts a pack within one part whole, with no upload", async () => {
    const b = bucket();
    const n = await stagePack(
      b,
      "k",
      body(7, 3),
      100,
      new BufferPool(10, 1),
      10,
    );
    expect(n).toBe(7);
    expect(b.calls).toEqual(["put k 7"]);
  });

  it("uploads a larger one in parts and completes it", async () => {
    const b = bucket();
    const n = await stagePack(
      b,
      "k",
      body(25, 4),
      100,
      new BufferPool(10, 1),
      10,
    );
    expect(n).toBe(25);
    expect(b.calls).toEqual([
      "create k",
      "part 1 10",
      "part 2 10",
      "part 3 5",
      "complete 1,2,3",
    ]);
  });

  it("aborts the upload when a part fails, its buffer back", async () => {
    const b = bucket(2);
    const pool = new BufferPool(10, 2);
    await expect(stagePack(b, "k", body(25, 4), 100, pool, 10)).rejects.toThrow(
      "part failed",
    );
    expect(b.calls.at(-1)).toBe("abort");
    expect(pool.available()).toBe(2);
  });
});

describe("peek", () => {
  it("gathers a body that ends within the limit", async () => {
    const p = await peek(body(5, 2), 10);
    expect(p.ended).toBe(true);
    expect([...p.head]).toEqual([0, 1, 2, 3, 4]);
  });

  it("gives back the whole of a longer body", async () => {
    const p = await peek(body(30, 4), 10);
    expect(p.ended).toBe(false);
    const all = new Uint8Array(await new Response(p.rest).arrayBuffer());
    expect([...all]).toEqual(Array.from({ length: 30 }, (_, i) => i % 251));
  });
});
