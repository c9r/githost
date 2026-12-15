// "Closes #n" (issues-closing.ts) over real DO SQL, with an engine that answers `log` from a list of
// commits: a move of the default branch arms one range per pusher (widened while it waits), each step
// reads one page of `new ^old` and closes the issues its commits (and a merged pull's body) name,
// crediting the merger or the pusher, and nothing else: no other repository, no pull request, nothing
// in code, no other branch.
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeEngineCommit,
  Granted,
} from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as IssuesClosing from "../src/issues/issues-closing.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import {
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  queued,
  withCollab,
} from "./fixtures/collab-world.ts";

const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

const sig = { name: "Octo", email: "octo@example.com", at: T0 };
const commitOf = (oid: string, message: string): CodeEngineCommit => ({
  oid,
  tree: "f".repeat(40),
  parents: [],
  author: sig,
  committer: sig,
  message,
});

type LogParams = {
  start: string[];
  hide: string[];
  limit: number;
  after: string | null;
};

/** An engine whose `log` answers pages of `commits` (newest first), recording each call's params. */
function withLog(
  access: Repo.ContextAccess,
  commits: CodeEngineCommit[],
  calls: LogParams[],
): Repo.ContextAccess {
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
      if (action !== "log")
        return Promise.reject(new Error("unexpected " + action));
      const p = params as LogParams;
      calls.push(p);
      const from =
        p.after === null ? 0 : commits.findIndex((c) => c.oid === p.after) + 1;
      return Promise.resolve({
        ok: true,
        value: commits.slice(from, from + p.limit),
      } as Engine.Answer<T>);
    },
  };
  return {
    ...access,
    context: {
      ...access.context,
      ports: {
        ...access.context.ports,
        engine,
        directory: {
          ...access.context.ports.directory,
          codeOwners: () =>
            Promise.resolve({
              owner: { login: "acme", organization: true },
              ids: new Map(),
            }),
        },
      },
    },
  };
}

function move(
  access: Repo.ContextAccess,
  by: number,
  name: string,
  old: string,
  next: string,
): void {
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name, old, new: next }],
      {
        by: { accountId: by, ownerId: null },
        kind: "user",
        reason: "push",
        session: null,
        chain: [],
      },
      T0,
      true,
    ),
  );
}

/** A token that writes, held to `paths`; []: any. */
const onToken = (paths: readonly string[]): Acts.Credential => ({
  kind: "token",
  id: "t-1",
  scopes: { contents: "write", issues: "write" },
  refs: [],
  paths: paths.length === 0 ? [] : [{ source: "this token", paths }],
});

const issue = (access: Repo.ContextAccess, title: string): number =>
  IssuesOps.openIssue(
    access,
    acting(OWNER, "admin"),
    { create: { title }, mentions: [] },
    T0,
  ).number;

/** Run every queued issues/closes step, as the alarm would. */
async function drain(access: Repo.ContextAccess): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    const rows = access.context.sql
      .exec<{ id: number; payload: string }>(
        "SELECT messageId AS id, payload FROM actor_queue WHERE type = 'issues/closes' ORDER BY messageId LIMIT 1",
      )
      .toArray();
    const row = rows[0];
    if (row === undefined) return;
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId = ?",
      row.id,
    );
    await IssuesClosing.closesStep(
      access,
      JSON.parse(row.payload) as IssuesClosing.ClosesMessage,
      T0 + 10,
    );
  }
}

describe("closes #n", () => {
  it("reads only the default branch's new commits, closes this repository's issues they name, and credits the pusher", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const one = issue(plain, "One");
      const two = issue(plain, "Two");
      const three = issue(plain, "Three");
      const four = issue(plain, "Four");
      const access = withLog(
        plain,
        [
          commitOf(
            C,
            "Fixes #" + String(one) + ", closes acme/web#" + String(two),
          ),
          commitOf(
            B,
            "Resolves other/web#" +
              String(three) +
              "; see `fixes #" +
              String(four) +
              "`",
          ),
        ],
        calls,
      );
      move(access, PERSON, "refs/heads/feature", ZERO, A);
      move(access, PERSON, "refs/heads/feature", A, B);
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      const state = (n: number) => IssuesSql.selectRow(access.context.sql, n);
      return {
        states: [one, two, three, four].map((n) => state(n)?.state),
        closedBy: state(one)?.closedById ?? null,
        left: access.context.sql.exec("SELECT id FROM issue_closing").toArray()
          .length,
      };
    });
    // Only main's move from A (not its creation, not feature), read as C ^A.
    expect(calls).toEqual([{ start: [C], hide: [A], limit: 100, after: null }]);
    // #1 and acme/web#2 close; other/web#3 isn't here, and #4 is in code.
    expect(out.states).toEqual(["closed", "closed", "open", "open"]);
    expect(out.closedBy).toBe(PERSON);
    expect(out.left).toBe(0);
  });

  it("widens a waiting range for the same pusher, and keeps another pusher's apart", async () => {
    const out = await withCollab((access) => {
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      move(access, PERSON, "refs/heads/main", B, C);
      move(access, OTHER, "refs/heads/main", C, A);
      return Promise.resolve({
        ranges: access.context.sql
          .exec<{ actor_id: number; old: string; new: string }>(
            "SELECT actor_id, old, new FROM issue_closing ORDER BY id",
          )
          .toArray(),
        steps: queued(access).filter((m) => m.type === "issues/closes").length,
      });
    });
    expect(out.ranges).toEqual([
      { actor_id: PERSON, old: A, new: C },
      { actor_id: OTHER, old: C, new: A },
    ]);
    expect(out.steps).toBe(2);
  });

  it("pages a long push a hundred commits at a time", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const n = issue(plain, "Deep");
      const commits = Array.from({ length: 150 }, (_, i) =>
        commitOf(
          i.toString(16).padStart(40, "0"),
          i === 149 ? "fix #" + String(n) : "work",
        ),
      );
      const access = withLog(plain, commits, calls);
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      await drain(access);
      return IssuesSql.selectRow(access.context.sql, n)?.state;
    });
    expect(calls.map((c) => c.after)).toEqual([
      null,
      (99).toString(16).padStart(40, "0"),
    ]);
    expect(out).toBe("closed");
  });

  it("closes what a merged pull's body names, credited to its merger, and never a pull request", async () => {
    const out = await withCollab(async (plain) => {
      const n = issue(plain, "Bug");
      const pull = PullsOps.openPull(
        plain,
        acting(PERSON, "write"),
        {
          create: {
            title: "Fix it",
            body: "Fixes #" + String(n),
            head: { ref: "fix", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      PullsSql.update(plain.context.sql, {
        number: pull,
        merged: {
          at: T0,
          by: { accountId: OWNER, ownerId: null },
          oid: C,
          method: "squash",
        },
      });
      const access = withLog(
        plain,
        [
          commitOf(
            C,
            "Fix it (#" + String(pull) + "), closes #" + String(pull),
          ),
        ],
        [],
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      const row = IssuesSql.selectRow(access.context.sql, n);
      return {
        state: row?.state,
        by: row?.closedById,
        pull: IssuesSql.selectRow(access.context.sql, pull)?.state,
      };
    });
    expect(out).toEqual({ state: "closed", by: OWNER, pull: "open" });
  });
});
