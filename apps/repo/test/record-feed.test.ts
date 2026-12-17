// The record's decision feed over real DO SQL: each open decision as a card on the outbox to the
// Inbox of each account its `for:` names (when it names nobody, the owner if that's not an organization), told again only when the
// card changes (not its time), withdrawn when it's decided, deleted or stops naming them, and a
// step at most FEED_PATHS paths, the rest left for the next.
import { describe, expect, it } from "vitest";
import * as RecordFeed from "../src/record/record-feed.ts";
import type * as Repo from "../src/repo/repo.ts";
import { T0, withCollab } from "./fixtures/collab-world.ts";

const A = "a".repeat(40);
const DIRECTORY: Record<string, number> = { carol: 12, erin: 14 };

/** The context with a directory that knows DIRECTORY's logins. */
function withDirectory(
  access: Repo.ContextAccess,
  organization = true,
): Repo.ContextAccess {
  const { context } = access;
  return {
    ...access,
    context: {
      ...context,
      ports: {
        ...context.ports,
        directory: {
          ...context.ports.directory,
          placeholders: () => Promise.resolve(new Map()),
          codeOwners: (_owner: number, names: readonly string[]) =>
            Promise.resolve({
              owner: { login: "acme", organization },
              ids: new Map(
                names.flatMap((n) => {
                  const id = DIRECTORY[n];
                  return id === undefined ? [] : [[n, id] as const];
                }),
              ),
            }),
        },
      },
    },
  };
}

/** A decision file's row, as a record pass leaves it. */
function decision(
  access: Repo.ContextAccess,
  path: string,
  front: Record<string, string | string[]>,
  title = "Width",
  at = T0,
): void {
  access.context.sql.exec(
    "INSERT OR REPLACE INTO record_files (path, project, kind, title, front, state, body, body_truncated, " +
      "added_sha, added_at, added_by, changed_sha, changed_at, changed_by, built_from) " +
      "VALUES (?, 'a', 'decision', ?, ?, NULL, '', 0, ?, ?, ?, ?, ?, ?, ?)",
    path,
    title,
    JSON.stringify(front),
    A,
    T0,
    JSON.stringify({ accountId: 2, name: "Mona" }),
    A,
    at,
    JSON.stringify({ accountId: 2, name: "Mona" }),
    A,
  );
}

type Told = [dest: string, path: string, open: boolean, title: unknown];

/** What the feed put on the outbox, oldest first, and forget it. */
function told(access: Repo.ContextAccess): Told[] {
  const { sql } = access.context;
  const out = sql
    .exec<{ dest: string; event: string }>(
      "SELECT dest, event FROM replication_out WHERE event LIKE '%inbox/decision%' ORDER BY seq",
    )
    .toArray()
    .map((r): Told => {
      const d = (
        JSON.parse(r.event) as {
          decision: { path: string; open: boolean; card: { title?: unknown } };
        }
      ).decision;
      return [r.dest.replace(/@\d+$/, ""), d.path, d.open, d.card.title];
    });
  sql.exec("DELETE FROM replication_out WHERE event LIKE '%inbox/decision%'");
  return out;
}

async function feed(
  access: Repo.ContextAccess,
  paths: readonly string[],
): Promise<void> {
  access.context.storage.transactionSync(() =>
    RecordFeed.marked(access.context.sql, paths, T0),
  );
  // The drain takes the message before its step.
  access.context.sql.exec("DELETE FROM actor_queue WHERE type = 'record/feed'");
  await RecordFeed.step(access, T0 + 1);
}

describe("record: the decision feed", () => {
  it("feeds each account `for:` names, no one for one naming nobody in an organization's repository, and no decided one", async () => {
    const out = await withCollab(async (plain) => {
      const access = withDirectory(plain);
      decision(access, "a/d/width.md", { for: ["@Carol", "erin", "nobody"] });
      decision(access, "a/d/open.md", {}, "Open");
      decision(access, "a/d/done.md", { for: ["carol"], decided: "yes" });
      await feed(access, ["a/d/width.md", "a/d/open.md", "a/d/done.md"]);
      return {
        told: told(access),
        pending: access.context.sql
          .exec("SELECT path FROM record_feed_pending")
          .toArray().length,
      };
    });
    expect(out.told).toEqual([
      ["inbox:12", "a/d/width.md", true, "Width"],
      ["inbox:14", "a/d/width.md", true, "Width"],
    ]);
    expect(out.pending).toBe(0);
  });

  it("feeds a decision that names nobody to the owner when that's a person, as its project page asks them", async () => {
    const out = await withCollab(async (plain) => {
      const access = withDirectory(plain, false);
      decision(access, "a/d/open.md", {}, "Open");
      await feed(access, ["a/d/open.md"]);
      return { told: told(access), owner: access.context.entity.ownerId };
    });
    expect(out.told).toEqual([
      ["inbox:" + String(out.owner), "a/d/open.md", true, "Open"],
    ]);
  });

  it("tells a changed card again, not a new time alone, and withdraws it from whom it stops asking", async () => {
    const out = await withCollab(async (plain) => {
      const access = withDirectory(plain);
      const path = "a/d/width.md";
      decision(access, path, { for: ["carol", "erin"] });
      await feed(access, [path]);
      told(access);
      // A rebuild's new time: nothing.
      decision(access, path, { for: ["carol", "erin"] }, "Width", T0 + 9);
      await feed(access, [path]);
      const sameCard = told(access);
      // Erin dropped, the title changed.
      decision(access, path, { for: ["carol"] }, "Width, again");
      await feed(access, [path]);
      const changed = told(access);
      // Decided: withdrawn from carol.
      decision(access, path, { for: ["carol"], decided: "narrow" });
      await feed(access, [path]);
      return { sameCard, changed, decided: told(access) };
    });
    expect(out.sameCard).toEqual([]);
    expect(out.changed).toEqual([
      ["inbox:14", "a/d/width.md", false, "Width"],
      ["inbox:12", "a/d/width.md", true, "Width, again"],
    ]);
    expect(out.decided).toEqual([
      ["inbox:12", "a/d/width.md", false, "Width, again"],
    ]);
  });

  it("withdraws a deleted decision, and takes at most FEED_PATHS paths a step, queueing the next", async () => {
    const out = await withCollab(async (plain) => {
      const access = withDirectory(plain);
      const { sql } = access.context;
      decision(access, "a/d/gone.md", { for: ["carol"] });
      await feed(access, ["a/d/gone.md"]);
      told(access);
      sql.exec("DELETE FROM record_files WHERE path = 'a/d/gone.md'");
      await feed(access, ["a/d/gone.md"]);
      const gone = told(access);
      const paths = Array.from(
        { length: RecordFeed.FEED_PATHS + 1 },
        (_, i) => "a/d/" + String(i).padStart(2, "0") + ".md",
      );
      for (const p of paths) decision(access, p, { for: ["carol"] });
      await feed(access, paths);
      const first = told(access).length;
      const left = sql
        .exec<{ path: string }>("SELECT path FROM record_feed_pending")
        .toArray()
        .map((r) => r.path);
      const queued = sql
        .exec("SELECT 1 FROM actor_queue WHERE payload LIKE '%record/feed%'")
        .toArray().length;
      await RecordFeed.step(access, T0 + 2);
      return { gone, first, left, queued, second: told(access).length };
    });
    expect(out.gone).toEqual([["inbox:12", "a/d/gone.md", false, "Width"]]);
    expect(out.first).toBe(RecordFeed.FEED_PATHS);
    expect(out.left).toEqual(["a/d/20.md"]);
    expect(out.queued).toBeGreaterThan(0);
    expect(out.second).toBe(1);
  });

  it("keeps its marks when the directory fails, and tries again in a minute", async () => {
    const out = await withCollab(async (plain) => {
      const access = withDirectory(plain);
      const failing: Repo.ContextAccess = {
        ...access,
        context: {
          ...access.context,
          ports: {
            ...access.context.ports,
            directory: {
              ...access.context.ports.directory,
              placeholders: () => Promise.resolve(new Map()),
              codeOwners: () => Promise.reject(new Error("directory down")),
            },
          },
        },
      };
      decision(access, "a/d/width.md", { for: ["carol"] });
      await feed(failing, ["a/d/width.md"]);
      const { sql } = access.context;
      return {
        told: told(access),
        pending: sql
          .exec<{ path: string }>("SELECT path FROM record_feed_pending")
          .toArray()
          .map((r) => r.path),
        due: sql
          .exec<{ due: number }>(
            "SELECT scheduled AS due FROM actor_queue WHERE payload LIKE '%record/feed%' ORDER BY scheduled DESC LIMIT 1",
          )
          .toArray()[0]?.due,
      };
    });
    expect(out.told).toEqual([]);
    expect(out.pending).toEqual(["a/d/width.md"]);
    expect(out.due).toBe(T0 + 1 + 60_000);
  });
});
