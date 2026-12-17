// RepoService's relay of a clone's wait (git-service.ts waited), in the Workers runtime: whatever
// breaks before the pack is piped (RepoDomain's lines ending, a line that isn't a plan, the engine
// refusing the concat), git's answer ends in an error. It never stays open for git to time out on.
import { describe, expect, it } from "vitest";
import { waited, wholeError } from "../src/git/git-service.ts";
import { Lines } from "../src/git/git-lines.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const STREAM = {
  acks: [],
  ready: true,
  shallowInfo: { shallow: [], unshallow: [] },
};

function linesOf(...lines: readonly unknown[]): Lines {
  const text = lines.map((l) => JSON.stringify(l) + "\n").join("");
  return new Lines(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(text));
        c.close();
      },
    }),
  );
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(encoder.encode(text));
      c.close();
    },
  });
}

/** What git reads of the relay: its text, or the error it ends in. */
async function read(
  s: ReadableStream<Uint8Array>,
): Promise<{ text: string } | { error: string }> {
  const reader = s.getReader();
  let text = "";
  try {
    for (;;) {
      const r: { done: boolean; value?: unknown } = await reader.read();
      if (r.done) return { text };
      if (r.value instanceof Uint8Array)
        text += decoder.decode(r.value, { stream: true });
    }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

const noConcat = () => Promise.reject(new Error("no concat expected"));
const noBuild = () => Promise.reject(new Error("no build expected"));

describe("RepoService's relay of a clone's wait", () => {
  it("ends in an error when RepoDomain's lines end before the plan", async () => {
    const got = await read(
      waited(
        linesOf({ progress: "githost: building one pack" }),
        noConcat,
        noBuild,
      ),
    );
    expect(got).toEqual({
      error: "repo's fetch answer ended while the clone waited",
    });
  });

  it("ends in an error when the line after the wait isn't a pack", async () => {
    const got = await read(
      waited(linesOf({ stream: STREAM, concat: null }), noConcat, noBuild),
    );
    expect(got).toEqual({
      error: "repo's fetch answer after the wait isn't a pack",
    });
  });

  it("ends in an error when the engine refuses the concat", async () => {
    const concat = {
      packs: ["r1/cover.pack"],
      objects: 1,
      scope: { read: ["r1"], keys: ["r1/cover.pack"], forget: [] },
      grant: "g",
    };
    const got = await read(
      waited(
        linesOf({ stream: STREAM, concat, bytes: 40 }),
        () => Promise.reject(new Error("the engine refused the key")),
        noBuild,
      ),
    );
    expect(got).toEqual({ error: "the engine refused the key" });
  });

  it("relays progress, then the error, and ends", async () => {
    const got = await read(
      waited(
        linesOf(
          { progress: "githost: building one pack" },
          { error: "githost: couldn't be built; try again" },
        ),
        noConcat,
        noBuild,
      ),
    );
    expect(got).toEqual({
      text:
        JSON.stringify({ progress: "githost: building one pack" }) +
        "\n" +
        JSON.stringify({ error: "githost: couldn't be built; try again" }) +
        "\n",
    });
  });

  it("relays the stored pack, its pack line with it, for the plan after the wait", async () => {
    const concat = {
      packs: ["r1/cover.pack"],
      objects: 1,
      scope: { read: ["r1"], keys: ["r1/cover.pack"], forget: [] },
      grant: "g",
    };
    const plans: unknown[] = [];
    const got = await read(
      waited(
        linesOf({ stream: STREAM, concat, bytes: 14 }),
        (plan) => {
          plans.push(plan);
          return Promise.resolve(
            streamOf(
              JSON.stringify({ pack: true, bytes: 14 }) + "\nPACK the cover",
            ),
          );
        },
        noBuild,
      ),
    );
    expect(plans).toEqual([{ stream: STREAM, concat, bytes: 14 }]);
    expect(got).toEqual({
      text: JSON.stringify({ pack: true, bytes: 14 }) + "\nPACK the cover",
    });
  });

  it("says the stored pack's error as a line, and ends", async () => {
    const concat = {
      packs: ["r1/cover.pack"],
      objects: 1,
      scope: { read: ["r1"], keys: ["r1/cover.pack"], forget: [] },
      grant: "g",
    };
    const got = await read(
      waited(
        linesOf({ stream: STREAM, concat, bytes: 14 }),
        () => Promise.resolve({ error: "githost: the readers are full" }),
        noBuild,
      ),
    );
    expect(got).toEqual({
      text: JSON.stringify({ error: "githost: the readers are full" }) + "\n",
    });
  });

  const ENGINE = {
    engine: { repo: "r1" },
    affinity: "r1",
  };

  it("relays the engine's pack, with its own pack line, when the plan after the wait is the engine's", async () => {
    const got = await read(
      waited(
        linesOf(
          { progress: "githost: building this clone's pack instead" },
          ENGINE,
        ),
        noConcat,
        // builtPack's answer carries its pack line: a flight's follow says it after its count.
        () =>
          Promise.resolve(
            streamOf(JSON.stringify({ pack: true }) + "\nPACK this clone's"),
          ),
      ),
    );
    expect(got).toEqual({
      text:
        JSON.stringify({
          progress: "githost: building this clone's pack instead",
        }) +
        "\n" +
        JSON.stringify({ pack: true }) +
        "\nPACK this clone's",
    });
  });

  it("says why when the engine's pack can't follow the wait", async () => {
    const got = await read(
      waited(linesOf(ENGINE), noConcat, () =>
        Promise.resolve({ error: "githost: the readers are full" }),
      ),
    );
    expect(got).toEqual({
      text: JSON.stringify({ error: "githost: the readers are full" }) + "\n",
    });
  });

  it("ends in an error, not a short pack, when the engine's pack is cut after the pack line", async () => {
    const cut = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode("PACK half"));
        c.error(new Error("the engine's stream was cut"));
      },
    });
    const got = await read(
      waited(linesOf(ENGINE), noConcat, () => Promise.resolve(cut)),
    );
    expect(got).toEqual({ error: "the engine's stream was cut" });
  });
});

describe("an engine's whole answer to a clone that waited", () => {
  const pkt = (text: string): string =>
    (text.length + 4).toString(16).padStart(4, "0") + text;

  it("is the engine's own refusal when it's an ERR line: busy says when to come back", async () => {
    const busy =
      "githost: the server is busy (builds waited 120s); try again in a minute";
    expect(await wholeError(streamOf(pkt(`ERR ${busy}\n`)))).toBe(busy);
  });

  it("never promises another try for an answer that isn't a refusal", async () => {
    const said = await wholeError(
      streamOf(pkt("packfile\n") + "PACK the engine's own"),
    );
    expect(said).toMatch(/can't be sent/);
    expect(said).not.toMatch(/try again/);
  });
});
