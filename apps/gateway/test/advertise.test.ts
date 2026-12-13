// The streamed ref advertisement (Repo.advertisement, LANDING #97): v0 info/refs and v2 ls-refs
// are encoded a page at a time in the Repo DO, byte for byte what the whole-list encoders give,
// at 100,000 refs, with pull request heads merged in and HEAD resolved without reading every ref.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ADVERTISE_PAGE, type RefRow, type Repo } from "../src/repo";
import { advertise, lsRefs } from "../src/wire";

const CAPS = [
  "multi_ack_detailed",
  "side-band-64k",
  "ofs-delta",
  "agent=githost/0.1",
];
const hex = (i: number) => i.toString(16).padStart(40, "0");

async function read(
  s: ReadableStream<Uint8Array>,
): Promise<{ bytes: Uint8Array; chunks: number; largest: number }> {
  const parts: Uint8Array[] = [];
  for await (const c of s) parts.push(c);
  const bytes = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    bytes.set(p, o);
    o += p.length;
  }
  return {
    bytes,
    chunks: parts.length,
    largest: Math.max(...parts.map((p) => p.length)),
  };
}

/** A Repo DO holding `n` branches (every 10th a tag with a peeled id) and `pulls` pull requests. */
async function seeded(
  name: string,
  n: number,
  pulls: number,
  defaultBranch?: string,
) {
  const stub = env.REPO.get(
    env.REPO.idFromName(name),
  ) as DurableObjectStub<Repo>;
  await runInDurableObject(stub, (_o, state) => {
    const sql = state.storage.sql;
    for (let i = 0; i < n; i++) {
      const tag = i % 10 === 9;
      sql.exec(
        "INSERT INTO refs VALUES (?, ?, ?)",
        tag
          ? `refs/tags/t${String(i).padStart(6, "0")}`
          : `refs/heads/b${String(i).padStart(6, "0")}`,
        hex(i + 1),
        tag ? hex(i + 2) : null,
      );
    }
    for (let p = 0; p < pulls; p++)
      sql.exec(
        "INSERT INTO reviews (title, target, author, author_kind, state, head, revision, created_at, updated_at) VALUES ('t', 'refs/heads/b000000', 'a', 'agent', 'open', ?, 1, 0, 0)",
        hex(0xfff00 + p),
      );
    if (defaultBranch)
      sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('default_branch', ?)",
        defaultBranch,
      );
  });
  // What the whole-list path read: state() (every ref, pull heads merged, HEAD).
  const whole = (await stub.state()) as { refs: RefRow[]; head: string | null };
  return { stub, whole };
}

describe("streamed ref advertisement", () => {
  it("at 100,000 refs: v0 and ls-refs equal the whole-list encoding, in bounded pages", async () => {
    const { stub, whole } = await seeded("adv-100k", 100_000, 3);
    expect(whole.refs.length).toBe(100_003);
    expect(whole.head).toBe("refs/heads/b000000");
    for (const service of ["git-upload-pack", "git-receive-pack"]) {
      const got = await read(
        await stub.advertisement({ service, capabilities: CAPS }),
      );
      const want = advertise({
        service,
        refs: whole.refs,
        head: whole.head,
        capabilities: CAPS,
      });
      expect(got.bytes.length).toBe(want.length);
      expect(Buffer.from(got.bytes).equals(Buffer.from(want))).toBe(true);
      // A page at a time: no chunk near the whole (6+ MB), ~ADVERTISE_PAGE refs each.
      expect(got.chunks).toBeGreaterThanOrEqual(
        Math.ceil(100_003 / ADVERTISE_PAGE),
      );
      expect(got.largest).toBeLessThan(ADVERTISE_PAGE * 200);
    }
    for (const args of [
      [],
      [
        "peel",
        "symrefs",
        "ref-prefix HEAD",
        "ref-prefix refs/heads/",
        "ref-prefix refs/tags/",
      ],
      ["ref-prefix refs/pull/"],
    ]) {
      const got = await read(await stub.advertisement({ lsRefs: args }));
      const want = lsRefs({ refs: whole.refs, head: whole.head, args });
      expect(
        Buffer.from(got.bytes).equals(Buffer.from(want)),
        args.join(","),
      ).toBe(true);
    }
  }, 120_000);

  it("pages end exactly on a page boundary; HEAD follows the default branch; empty repositories", async () => {
    const { stub, whole } = await seeded(
      "adv-edge",
      ADVERTISE_PAGE,
      0,
      "refs/heads/b000003",
    );
    expect(whole.head).toBe("refs/heads/b000003");
    const got = await read(
      await stub.advertisement({
        service: "git-upload-pack",
        capabilities: CAPS,
      }),
    );
    expect(
      Buffer.from(got.bytes).equals(
        Buffer.from(
          advertise({
            service: "git-upload-pack",
            refs: whole.refs,
            head: whole.head,
            capabilities: CAPS,
          }),
        ),
      ),
    ).toBe(true);
    const empty = await seeded("adv-empty", 0, 0);
    expect(empty.whole.head).toBeNull();
    for (const service of ["git-upload-pack", "git-receive-pack"]) {
      const e = await read(
        await empty.stub.advertisement({ service, capabilities: CAPS }),
      );
      expect(
        Buffer.from(e.bytes).equals(
          Buffer.from(
            advertise({ service, refs: [], head: null, capabilities: CAPS }),
          ),
        ),
      ).toBe(true);
    }
    expect(
      new TextDecoder().decode(
        (await read(await empty.stub.advertisement({ lsRefs: ["symrefs"] })))
          .bytes,
      ),
    ).toBe("0000");
  });
});
