// The branch and tag lists read one page of refs and its total (Repo.refsUnder), never every ref;
// the `protected=` filter scans at most REF_SCAN branches and says when it stopped.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { REF_SCAN } from "../src/repo";

const oid = (i: number) => i.toString(16).padStart(40, "0");
const five = (i: number) => String(i).padStart(5, "0");

async function seeded(name: string, branches: number, tags: number) {
  const stub = await constructed(env.REPO.get(env.REPO.idFromName(name)));
  await runInDurableObject(stub, (_o, state) => {
    const sql = state.storage.sql;
    for (let i = 0; i < branches; i++)
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES (?, ?)",
        `refs/heads/${i % 10 === 0 ? "release/" : "b"}${five(i)}`,
        oid(i),
      );
    for (let i = 0; i < tags; i++)
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES (?, ?)",
        `refs/tags/v${five(i)}`,
        oid(i),
      );
    sql.exec(
      "INSERT INTO refs (name, oid) VALUES ('refs/archive/heads/b00000/20261201T000000Z', ?)",
      oid(1),
    );
  });
  return stub;
}

describe("Repo.refsUnder", () => {
  it("reads one page by name with the true total", async () => {
    const stub = await seeded("refsunder/page", 250, 120);
    const p = await stub.refsUnder({
      prefix: "refs/heads/",
      limit: 100,
      offset: 200,
      desc: false,
      only: null,
    });
    expect(p.total).toBe(250);
    expect(p.refs).toHaveLength(50);
    expect(p.truncated).toBe(false);
    const t = await stub.refsUnder({
      prefix: "refs/tags/",
      limit: 100,
      offset: 0,
      desc: true,
      only: null,
    });
    expect(t.total).toBe(120);
    expect(t.refs).toHaveLength(100);
    expect(t.refs[0]?.name).toBe(`refs/tags/v${five(119)}`);
  });

  it("filters by protection, counting the matches", async () => {
    const stub = await seeded("refsunder/protected", 250, 0);
    const only = { patterns: ["release/**"], protected: true };
    const yes = await stub.refsUnder({
      prefix: "refs/heads/",
      limit: 10,
      offset: 20,
      desc: false,
      only,
    });
    expect(yes.total).toBe(25);
    expect(yes.refs.map((r) => r.name)).toEqual([
      "refs/heads/release/00200",
      "refs/heads/release/00210",
      "refs/heads/release/00220",
      "refs/heads/release/00230",
      "refs/heads/release/00240",
    ]);
    const no = await stub.refsUnder({
      prefix: "refs/heads/",
      limit: 100,
      offset: 0,
      desc: false,
      only: { ...only, protected: false },
    });
    expect(no.total).toBe(225);
    expect(no.refs).toHaveLength(100);
    expect(no.truncated).toBe(false);
  });

  it("stops a filtered scan at REF_SCAN branches and says so", async () => {
    const stub = await seeded("refsunder/scan", REF_SCAN + 20, 0);
    const p = await stub.refsUnder({
      prefix: "refs/heads/",
      limit: 100,
      offset: 0,
      desc: false,
      only: { patterns: ["nothing"], protected: false },
    });
    expect(p.truncated).toBe(true);
    expect(p.total).toBe(REF_SCAN);
    expect(p.refs).toHaveLength(100);
  });
});
