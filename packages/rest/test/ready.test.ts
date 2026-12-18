import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SqliteD1 } from "../../directory/test/sqlite-d1.ts";
import { reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { ReadyAnswer, ReadyEntry } from "@githost/repo/inbox";
import {
  BOUNDS,
  MAX_OWNERS,
  readyForYou,
  type RolesPort,
} from "../src/ready.ts";
import type { Deps } from "../src/deps.ts";
import {
  AGENT,
  HUBBER,
  KIOSK,
  MIGRATIONS,
  MONA,
  ORIGIN,
  SECRET,
  WEB,
  mona,
  world,
} from "./fakes.ts";

const review = (repoId: number, number: number): ReadyEntry => ({
  kind: "review",
  repoId,
  subject: {
    type: "PullRequest",
    number,
    title: "Pull " + String(number),
    url: `/repos/${String(repoId)}/pulls/${String(number)}`,
  },
  askedBy: AGENT,
  words: { text: "Please look", more: true },
  for: { issue: 7 },
  alike: false,
});

/** A directory of `repos`, each in an account of its own. */
function directoryOf(repos: readonly number[]): Deps["directory"] {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  for (const id of repos)
    d1.db.exec(
      "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
        `(${String(id)}, 'o${String(id)}', 'o${String(id)}', 'User', 1);` +
        "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES " +
        `(${String(id)}, ${String(id)}, 'r', 'r', 1, 'ready', 1)`,
    );
  return reads(d1);
}

/** Mona's Inbox answering `entries`, and what was asked of it. */
function withReady(entries: readonly ReadyEntry[], extra: object = {}) {
  const w = world(mona);
  const calls: string[] = [];
  const answer: ReadyAnswer = { asOf: 1000, entries, ...extra };
  const deps: Deps = {
    ...w.deps,
    inbox: {
      token: "seal-repo",
      InboxDomain: {
        getByName: () => ({
          fetch: (url: string | URL | Request, init?: RequestInit) => {
            calls.push(
              (init?.method ?? "GET") +
                " " +
                new URL(url instanceof Request ? url.url : url).pathname,
            );
            return Promise.resolve(Response.json(answer));
          },
        }),
      },
    } as unknown as Deps["inbox"],
  };
  return { deps, counts: w.counts, calls };
}

/** Roles for the caller on `readable` only, with the Tenants asked. */
function rolesOn(readable: readonly number[]) {
  const asked: { tenant: number; repos: readonly number[] }[] = [];
  const roles: RolesPort = (tenant, body) => {
    asked.push({ tenant, repos: body.repos });
    assert.deepEqual(body.accounts, [MONA]);
    return Promise.resolve({
      roles: body.repos
        .filter((id) => readable.includes(id))
        .map((repoId) => ({ repoId, accountId: MONA, role: "read" as const })),
    });
  };
  return { asked, roles };
}

void describe("readyForYou", () => {
  void it("names each ask where the caller reads, and leaves out the rest whole", async () => {
    const { deps, calls } = withReady([
      review(SECRET, 9),
      review(KIOSK, 3),
      review(WEB, 2),
    ]);
    const { asked, roles } = rolesOn([KIOSK, WEB]);
    const r = await readyForYou(deps, roles);
    assert.deepEqual(
      r.items.map((i) => i.subject.html_url),
      [ORIGIN + "/mona/kiosk/pull/3", ORIGIN + "/hubber/web/pull/2"],
    );
    assert.deepEqual(r.items[0], {
      kind: "review",
      repository: {
        full_name: "mona/kiosk",
        html_url: ORIGIN + "/mona/kiosk",
      },
      subject: {
        type: "PullRequest",
        number: 3,
        path: null,
        title: "Pull 3",
        html_url: ORIGIN + "/mona/kiosk/pull/3",
      },
      asked_by: { login: "mona/helper", type: "Bot" },
      words: { text: "Please look", more: true },
      for_issue: { number: 7, html_url: ORIGIN + "/mona/kiosk/issues/7" },
      alike: false,
    });
    // Nothing says that one was left out.
    assert.equal(r.more, false);
    assert.doesNotMatch(JSON.stringify(r), /secret|Pull 9/);
    assert.deepEqual(asked, [
      { tenant: HUBBER, repos: [SECRET, WEB] },
      { tenant: MONA, repos: [KIOSK] },
    ]);
    // Looking marks nothing read.
    assert.deepEqual(calls, ["GET /ready"]);
  });

  void it("fails when a Tenant doesn't answer, rather than answer short", async () => {
    const { deps } = withReady([review(KIOSK, 3), review(WEB, 2)]);
    const down = new HttpError({
      status: 503,
      type: "unavailable",
      message: "",
    });
    await assert.rejects(
      readyForYou(deps, (tenant, body) =>
        tenant === HUBBER
          ? Promise.reject(down)
          : rolesOn([KIOSK]).roles(tenant, body),
      ),
      down,
    );
  });

  void it("asks no Tenant with nothing asked, and passes on what a token keeps back", async () => {
    const { deps, counts } = withReady([], { withheld: ["issues"] });
    const { asked, roles } = rolesOn([]);
    assert.deepEqual(await readyForYou(deps, roles), {
      as_of: "1970-01-01T00:00:01.000Z",
      items: [],
      more: false,
      withheld: ["issues"],
    });
    assert.deepEqual(asked, []);
    assert.equal(counts.d1, 0);
  });

  void it("asks at most MAX_OWNERS Tenants, and says when that left some out", async () => {
    const { deps } = withReady(
      Array.from({ length: MAX_OWNERS + 1 }, (_, i) => review(9000 + i, 1)),
    );
    // A repository of its own owner each.
    const many: Deps = {
      ...deps,
      directory: directoryOf(
        Array.from({ length: MAX_OWNERS + 1 }, (_, i) => 9000 + i),
      ),
    };
    const { asked, roles } = rolesOn(
      Array.from({ length: MAX_OWNERS + 1 }, (_, i) => 9000 + i),
    );
    const r = await readyForYou(many, roles);
    assert.equal(asked.length, MAX_OWNERS);
    assert.equal(r.items.length, MAX_OWNERS);
    assert.equal(r.more, true);
    assert.equal(BOUNDS.readyForYou, 2 + MAX_OWNERS);
  });
});
