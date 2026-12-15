// GET /api/repos/:r/refs (the ref picker, Repo.refList) reads a bounded list: at most REF_LIST
// branches (the default first) and REF_LIST tags, each kind's true total, the refs a page names
// in `include`, and the refs of the latest REF_LIST_RECENT updates (recent pushes).
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { REF_LIST } from "../src/repo";

const oid = (i: number) => i.toString(16).padStart(40, "0");
const three = (i: number) => String(i).padStart(3, "0");
const BRANCHES = REF_LIST + 50;
const TAGS = REF_LIST + 50;

async function seeded(name: string) {
  const stub = await constructed(env.REPO.get(env.REPO.idFromName(name)));
  await runInDurableObject(stub, (_o, state) => {
    const sql = state.storage.sql;
    sql.exec(
      "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
      oid(9999),
    );
    for (let i = 0; i < BRANCHES; i++)
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES (?, ?)",
        `refs/heads/b${three(i)}`,
        oid(i),
      );
    for (let i = 0; i < TAGS; i++)
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES (?, ?)",
        `refs/tags/v${three(i)}`,
        oid(1000 + i),
      );
    sql.exec(
      "INSERT INTO refs (name, oid) VALUES ('refs/archive/heads/b000/20261201T000000Z', ?)",
      oid(1),
    );
    // A pull request whose head is b005's tip, and a recent push to b140 (past the cut).
    sql.exec(
      "INSERT INTO reviews (title, target, author, author_kind, state, head, revision, created_at, updated_at) VALUES ('t', 'refs/heads/main', 'ada', 'agent', 'open', ?, 1, 0, 0)",
      oid(5),
    );
    sql.exec(
      "INSERT INTO ref_log (agent, ref, old, new, at) VALUES ('ada', 'refs/heads/b140', ?, ?, 0)",
      oid(0),
      oid(140),
    );
  });
  return stub;
}

describe("the ref picker's list", () => {
  it("lists at most REF_LIST of each kind with true totals, the default branch, included and recently pushed refs", async () => {
    const stub = await seeded("reflist/repo");
    const l = await stub.refList({
      limit: REF_LIST,
      q: "",
      include: [
        "b145",
        "refs/tags/v000",
        "refs/archive/heads/b000/20261201T000000Z",
        "nope",
      ],
    });
    expect(l.branches).toBe(BRANCHES + 1);
    expect(l.tags).toBe(TAGS);
    const names = l.refs.map((r) => r.name);
    const heads = names.filter((n) => n.startsWith("refs/heads/"));
    const tags = names.filter((n) => n.startsWith("refs/tags/"));
    // The first REF_LIST by name, plus main (the default), b140 (recent push) and b145 (included).
    expect(heads).toHaveLength(REF_LIST + 3);
    expect(heads).toContain("refs/heads/main");
    expect(names).toEqual([...names].sort());
    expect(heads).toContain(`refs/heads/b${three(REF_LIST - 1)}`);
    expect(heads).not.toContain(`refs/heads/b${three(REF_LIST)}`);
    expect(heads).toContain("refs/heads/b140");
    expect(heads).toContain("refs/heads/b145");
    // The last REF_LIST by name, plus v000 (included).
    expect(tags).toHaveLength(REF_LIST + 1);
    expect(tags).toContain(`refs/tags/v${three(TAGS - 1)}`);
    expect(tags).not.toContain(`refs/tags/v${three(TAGS - REF_LIST - 1)}`);
    expect(tags).toContain("refs/tags/v000");
    expect(tags).not.toContain("refs/tags/v001");
    expect(names.filter((n) => n.startsWith("refs/archive/"))).toEqual([]);
    expect(l.refs.find((r) => r.name === "refs/heads/b005")?.pull).toBe(1);
    expect(
      l.refs.find((r) => r.name === "refs/heads/b006")?.pull,
    ).toBeUndefined();
  });

  it("searches with q, and the totals count the matches", async () => {
    const stub = await seeded("reflist/search");
    const l = await stub.refList({ limit: REF_LIST, q: "B14", include: [] });
    expect(l.branches).toBe(10);
    expect(l.tags).toBe(0);
    const heads = l.refs
      .map((r) => r.name)
      .filter((n) => n.startsWith("refs/heads/"));
    // b140…b149; b140 is a recent push either way, and main isn't put first in a search.
    expect(heads).toHaveLength(10);
    expect(heads).not.toContain("refs/heads/main");
  });
});
