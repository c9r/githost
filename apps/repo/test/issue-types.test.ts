// Issue types on issues over real DO SQL: set by name from the owner's types as held, changed and
// taken off with GitHub's events, triage only, never on a pull request; and the held list read again
// from the Tenant when stale, so a rename shows and a deleted type names nothing.
import { describe, expect, it } from "vitest";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as IssuesTypes from "../src/issues/issues-types.ts";
import * as Issues from "../src/issues/issues.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as IssueTypes from "../src/tenant/issue-types/issue-types.ts";
import {
  OWNER,
  PERSON,
  T0,
  acting,
  eventTypes,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";

const owner = acting(OWNER, "admin");
const reader = acting(PERSON, "read");

const type = (
  typeId: number,
  name: string,
  isEnabled = true,
): IssueTypes.Val => ({
  typeId,
  name,
  description: null,
  color: "red",
  isEnabled,
  createdAt: T0,
  updatedAt: T0,
});

const BUG = type(1, "Bug");
const TASK = type(2, "Task");
const OFF = type(3, "Spike", false);

/** The access with a Tenant that answers `types`, and counts its calls. */
function withTypes(
  access: Repo.ContextAccess,
  types: readonly IssueTypes.Val[],
): { readonly access: Repo.ContextAccess; readonly calls: () => number } {
  let calls = 0;
  const { ports } = access.context;
  return {
    access: {
      ...access,
      context: {
        ...access.context,
        ports: {
          ...ports,
          tenant: {
            ...ports.tenant,
            issueTypes: () => {
              calls += 1;
              return Promise.resolve([...types]);
            },
          },
        },
      },
    },
    calls: () => calls,
  };
}

const open = (
  access: Repo.ContextAccess,
  who: Issues.Acting,
  typeName?: string,
): Issues.Val =>
  IssuesOps.openIssue(
    access,
    who,
    { create: { title: "T", type: typeName }, mentions: [] },
    T0,
  );

const edit = (
  access: Repo.ContextAccess,
  n: number,
  typeName: string | null,
): Issues.Val =>
  IssuesOps.editIssue(
    access,
    owner,
    { number: n, patch: { type: typeName }, mentions: [] },
    T0 + 1,
  );

describe("issue types", () => {
  it("sets one by name on open and edit, changes and takes it off, with GitHub's events", async () => {
    const out = await withCollab((access) => {
      IssuesSql.holdTypes(access.context.sql, [BUG, TASK, OFF], T0);
      const a = open(access, owner, "bug");
      const dropped = open(access, reader, "Bug");
      const changed = edit(access, a.number, "Task");
      const removed = edit(access, a.number, null);
      return {
        a,
        dropped,
        changed,
        removed,
        unknown: thrown(() => edit(access, a.number, "Epic")).status,
        off: thrown(() => edit(access, a.number, "Spike")).status,
        events: IssuesSql.selectEvents(
          access.context.sql,
          access.context.entity.repoId,
          a.number,
          0,
          100,
        ).items.map((e) => e.data),
        types: eventTypes(access),
      };
    });
    expect(out.a.type?.name).toBe("Bug");
    expect(out.dropped.type).toBeNull();
    expect(out.changed.type?.typeId).toBe(TASK.typeId);
    expect(out.removed.type).toBeNull();
    expect([out.unknown, out.off]).toEqual([422, 422]);
    expect(out.events.filter((d) => d.event.startsWith("issue_type"))).toEqual([
      { event: "issue_type_added", typeName: "Bug", fromName: null },
      { event: "issue_type_changed", typeName: "Task", fromName: "Bug" },
      { event: "issue_type_removed", typeName: null, fromName: "Task" },
    ]);
    expect(out.types).toContain("issues.typed");
    expect(out.types).toContain("issues.untyped");
  });

  it("reads the owner's types again only when stale and in use, so a rename shows and a deletion names nothing", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const none = withTypes(access, [BUG]);
      await IssuesTypes.freshTypes(none.access, T0);
      // No issue carries a type: nothing to name, so nothing read.
      const idle = none.calls();
      // A write naming a type it doesn't hold reads them.
      await IssuesTypes.typesFor(none.access, "Bug", T0);
      const n = open(none.access, owner, "Bug").number;
      const renamed = withTypes(access, [{ ...BUG, name: "Defect" }]);
      await IssuesTypes.freshTypes(renamed.access, T0 + 1000);
      const fresh = renamed.calls();
      await IssuesTypes.freshTypes(
        renamed.access,
        T0 + Issues.TYPES_HELD_MS + 1,
      );
      const name = IssuesOps.mustIssue(access, n).type?.name;
      const gone = withTypes(access, []);
      await IssuesTypes.freshTypes(gone.access, T0 + 3 * Issues.TYPES_HELD_MS);
      return {
        idle,
        read: none.calls(),
        fresh,
        renamedCalls: renamed.calls(),
        name,
        after: IssuesSql.select(sql, access.context.entity.repoId, n)?.type,
      };
    });
    expect(out).toEqual({
      idle: 0,
      read: 1,
      fresh: 0,
      renamedCalls: 1,
      name: "Defect",
      after: null,
    });
  });
});
