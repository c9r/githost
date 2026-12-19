// The subscriptions aspect: watching a repository, as GitHub's, over real DO SQL: the row, its Inbox
// copy on the outbox stream in the same transaction, and its watchers a page at a time.
import { describe, expect, it } from "vitest";
import type * as Repo from "../src/repo/repo.ts";
import * as SubscriptionsSql from "../src/subscriptions/subscriptions-sql.ts";
import * as SubscriptionsOps from "../src/subscriptions/subscriptions-ops.ts";
import {
  AGENT,
  OTHER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const reader = (id: number) => acting(id, "read");

/** The repository at this visibility, its Tenant giving only `readers` a role. */
const seen = (
  access: Repo.ContextAccess,
  visibility: Repo.Context["entity"]["visibility"],
  readers: readonly number[],
): Repo.ContextAccess => ({
  ...access,
  context: {
    ...access.context,
    entity: { ...access.context.entity, visibility },
    ports: {
      ...access.context.ports,
      tenant: {
        ...access.context.ports.tenant,
        roles: async (_tenantId, body) => ({
          roles: body.repos.flatMap((repoId) =>
            body.accounts
              .filter((id) => readers.includes(id))
              .map((accountId) => ({
                repoId,
                accountId,
                role: "read" as const,
              })),
          ),
        }),
      },
    },
  },
});

/** What each Inbox was sent of the repository's watching, in order. */
const told = (access: Repo.ContextAccess): string[] =>
  access.context.sql
    .exec<{ dest: string; event: string }>(
      "SELECT dest, event FROM replication_out WHERE dest LIKE 'inbox:%' ORDER BY rowid",
    )
    .toArray()
    .map((r) => {
      const e = JSON.parse(r.event) as { type: string; since: number };
      return (
        r.dest.slice("inbox:".length, r.dest.indexOf("@")) +
        " " +
        e.type +
        " " +
        String(e.since - T0)
      );
    });

describe("watching a repository", () => {
  it("is the caller's own, kept from when it began, and copied to their Inbox each time they ask", async () => {
    await withCollab((access) => {
      const me = reader(PERSON);
      expect(SubscriptionsOps.read(access, me)).toEqual({
        subscribed: false,
        at: null,
      });
      SubscriptionsOps.subscribe(access, me, T0);
      expect(SubscriptionsOps.subscribe(access, me, T0 + 5)).toEqual({
        subscribed: true,
        at: T0,
      });
      expect(SubscriptionsOps.read(access, reader(OTHER)).subscribed).toBe(
        false,
      );
      SubscriptionsOps.unsubscribe(access, me, T0 + 9);
      // Stopping when not watching tells no one.
      SubscriptionsOps.unsubscribe(access, me, T0 + 10);
      expect(SubscriptionsOps.read(access, me).subscribed).toBe(false);
      expect(told(access)).toEqual([
        `${String(PERSON)} inbox/subscription-put 0`,
        `${String(PERSON)} inbox/subscription-put 0`,
        `${String(PERSON)} inbox/subscription-delete 9`,
      ]);
    });
  });

  it("a late delete leaves a watch begun since, and may come twice", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      SubscriptionsOps.subscribe(access, reader(PERSON), T0 + 5);
      expect(SubscriptionsSql.delete(sql, PERSON, T0 + 4)).toBe(false);
      expect(SubscriptionsSql.selectAt(sql, PERSON)).toBe(T0 + 5);
      expect(SubscriptionsSql.delete(sql, PERSON, T0 + 5)).toBe(true);
      expect(SubscriptionsSql.delete(sql, PERSON, T0 + 5)).toBe(false);
    });
  });

  it("lists its watchers by account, a page at a time", async () => {
    await withCollab(async (world) => {
      const access = seen(world, "public", []);
      const ids = [PERSON, OTHER, AGENT].sort((a, b) => a - b);
      for (const id of ids) SubscriptionsOps.subscribe(access, reader(id), T0);
      const first = await SubscriptionsOps.list(access, {
        after: 0,
        limit: 2,
        skip: 0,
      });
      expect(first.subscribers.map((s) => s.accountId)).toEqual(
        ids.slice(0, 2),
      );
      expect(first.next).toBe(ids[1]);
      const rest = await SubscriptionsOps.list(access, {
        after: first.next ?? 0,
        limit: 2,
        skip: 0,
      });
      expect(rest.subscribers.map((s) => s.accountId)).toEqual(ids.slice(2));
      expect(rest.next).toBeNull();
    });
  });

  it("of a private repository, lists only the watchers who read it now", async () => {
    await withCollab(async (world) => {
      const access = seen(world, "private", [PERSON]);
      for (const id of [PERSON, OTHER])
        SubscriptionsOps.subscribe(access, reader(id), T0);
      const page = await SubscriptionsOps.list(access, {
        after: 0,
        limit: 100,
        skip: 0,
      });
      expect(page.subscribers.map((s) => s.accountId)).toEqual([PERSON]);
      // Kept: they're listed again once they read it again.
      expect(SubscriptionsOps.read(access, reader(OTHER)).subscribed).toBe(
        true,
      );
    });
  });
});
