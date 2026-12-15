// The record summary's scheduling in the Repo DO (src/repo/record.ts): when a compute is armed.
// The summary itself, computed by the engine, is in tests/api/record.ts.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { commentSort, frontMatter } from "../src/repo/record";

let k = 0;
const fresh = async () => {
  const stub = await constructed(
    repoStub(env, `record-unit-${++k}-${Date.now()}`),
  );
  await stub.state(); // schema
  return stub;
};
const armed = (stub: Awaited<ReturnType<typeof fresh>>) =>
  runInDurableObject(
    stub,
    (_: Repo, s) =>
      s.storage.sql
        .exec<{ due: number }>(
          "SELECT due FROM _retention WHERE pass = 'record'",
        )
        .toArray()[0]?.due ?? null,
  );
const viewer = { login: undefined, owner: true };

describe("record scheduling", () => {
  it("a repository whose refs never moved arms nothing and reads as empty", async () => {
    const stub = await fresh();
    const r = await stub.recordSummary(viewer);
    expect(r !== "no-project" && [r.pending, r.project, r.projects]).toEqual([
      false,
      null,
      [],
    ]);
    expect((await stub.accessInfoWith(false, false)).record).toBe(false);
    expect(await armed(stub)).toBeNull();
  });

  it("a repository with branches from before records (an upgrade) is computed on its first read", async () => {
    const stub = await fresh();
    // Branches, but no ref update ever counted and no summary: as after an upgrade.
    await runInDurableObject(stub, (_: Repo, s) =>
      s.storage.sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
        "a".repeat(40),
      ),
    );
    expect(await armed(stub)).toBeNull();
    const r = await stub.recordSummary(viewer);
    expect(r !== "no-project" && r.pending).toBe(true);
    const due = await armed(stub);
    expect(due).not.toBeNull();
    expect(due! - Date.now()).toBeLessThanOrEqual(2_000);
  });

  it("the repository's GET starts it too", async () => {
    const stub = await fresh();
    await runInDurableObject(stub, (_: Repo, s) =>
      s.storage.sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
        "a".repeat(40),
      ),
    );
    expect((await stub.accessInfoWith(false, false)).record).toBe(false);
    expect(await armed(stub)).not.toBeNull();
    // And once: a second read finds it counted.
    const gen = await runInDurableObject(
      stub,
      (_: Repo, s) =>
        s.storage.sql
          .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'record_gen'")
          .one().v,
    );
    await stub.accessInfoWith(false, false);
    expect(
      await runInDurableObject(
        stub,
        (_: Repo, s) =>
          s.storage.sql
            .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'record_gen'")
            .one().v,
      ),
    ).toBe(gen);
  });
});

describe("a comment's place in its conversation (commentSort)", () => {
  const day = Date.UTC(2026, 11, 5, 9);
  it("is the name's date, then when it was added, then the path", () => {
    const zed = commentSort("issues/a/2026-12-05-zed.md", day);
    const amy = commentSort("issues/a/2026-12-05-amy.md", day + 60_000);
    expect(zed < amy).toBe(true);
    expect(zed.startsWith("2026-12-05|")).toBe(true);
  });
  it("takes the commit's date for a name without a real date", () => {
    for (const p of ["issues/a/note.md", "issues/a/2026-13-40-x.md"])
      expect(commentSort(p, day).slice(0, 10)).toBe("2026-12-05");
  });
  it("breaks a same-second tie by name, a -N suffix as a number, none first", () => {
    const order = [
      "issues/a/2026-12-13-scout-10.md",
      "issues/a/2026-12-13-scout-2.md",
      "issues/a/2026-12-13-scout.md",
      "issues/a/2026-12-13-scout-3.md",
    ]
      .map((p) => [p, commentSort(p, day)] as const)
      .sort((x, y) => (x[1] < y[1] ? -1 : 1))
      .map(([p]) => p.slice(9));
    expect(order).toEqual([
      "2026-12-13-scout.md",
      "2026-12-13-scout-2.md",
      "2026-12-13-scout-3.md",
      "2026-12-13-scout-10.md",
    ]);
  });
  it("puts an earlier date first whenever it was added", () => {
    expect(
      commentSort("issues/a/2026-12-01-x.md", day + 86_400_000) <
        commentSort("issues/a/2026-12-02-y.md", day),
    ).toBe(true);
  });
});

describe("front matter as the engine reads it (frontMatter, issues.rs front_matter)", () => {
  it("reads strings and lists, skips nested, inline maps and block scalars, keeps empty lists", () => {
    // issues.rs's own case, reads_front_matter_leniently: the two readers must agree.
    const t =
      "---\ntitle: \"Fix: the board\"\nstate: doing\nrank: a0V\nassignees: [ana, 'bo']\nlabels:\n  - ui\n  - a11y\nmeta:\n  nested: skipped\nowner: {name: ana}\nnotes: |\n  block\nempty:\n---\n# Heading\n\nBody.\n";
    const { front, body } = frontMatter(t);
    expect(front).toEqual({
      title: "Fix: the board",
      state: "doing",
      rank: "a0V",
      assignees: ["ana", "bo"],
      labels: ["ui", "a11y"],
      empty: [],
    });
    expect(
      frontMatter("---\nassignees: []\nlabels: [ ]\nstate: todo\n---\n").front,
    ).toEqual({ assignees: [], labels: [], state: "todo" });
    expect(body).toBe("# Heading\n\nBody.\n");
    expect(frontMatter("# No front matter\n").front).toEqual({});
    expect(frontMatter("---\nstate: x\n").front).toEqual({});
  });
});
