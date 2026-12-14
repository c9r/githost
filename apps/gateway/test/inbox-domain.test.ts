// The Inbox Domain (src/inbox/): its edge through the client (what an Inbox never constructed
// answers, refusals before any route), and past the edge with the claims the verifier will mint
// (construction, the owner's mutes), driven inside the object until the verifier lands.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type * as Inbox from "../src/inbox/inbox";
import type { Claims } from "../src/inbox/inbox-auth";
import * as InboxClient from "../src/inbox/inbox-client";
import {
  routeInboxDomainFor,
  type InboxDomain,
} from "../src/inbox/inbox-domain";
import type * as Mute from "../src/inbox/mutes/mutes";
import { PAGE } from "../src/inbox/mutes/mutes";
import type { HttpError } from "../src/util/http-error";
import type { Routing } from "../src/util/routing";

/** The HttpError a call threw. */
async function refusal(call: Promise<unknown>): Promise<HttpError> {
  try {
    await call;
  } catch (error) {
    return error as HttpError;
  }
  throw new Error("the call succeeded");
}

/** The tables in an Inbox's object, read inside it. */
async function tablesOf(accountId: number): Promise<string[]> {
  return await runInDurableObject(
    env.InboxDomain.getByName("i" + accountId),
    (_d: InboxDomain, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .toArray()
        .map((r) => r.name),
  );
}

/** A request's answer, routed past the edge with `claims`, inside the Inbox's object. */
interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** Send a request into an Inbox as `claims` (the edge's verification skipped). */
async function send(
  accountId: number,
  claims: Claims | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  return await runInDurableObject(
    env.InboxDomain.getByName("i" + accountId),
    async (domain: InboxDomain) => {
      const url = new URL("https://inbox.local" + path);
      const request = new Request(url, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }),
      });
      const routing: Routing = {
        env: domain.env,
        url,
        path: url.pathname,
        request,
      };
      try {
        const response = await routeInboxDomainFor(domain, routing, claims);
        const text = await response.text();
        return {
          status: response.status,
          body: text === "" ? undefined : JSON.parse(text),
        };
      } catch (error) {
        return { status: (error as HttpError).status, body: undefined };
      }
    },
  );
}

const construct: Claims = {
  kind: "service",
  from: "a1",
  purpose: "construct",
  for: null,
};
const deleting: Claims = {
  kind: "service",
  from: "a1",
  purpose: "delete",
  for: null,
};
/** The principal whose Inbox it is, by its account id. */
function owner(accountId: number): Claims {
  return { kind: "user", id: accountId, login: "u" + accountId, owner: null };
}
const stranger: Claims = {
  kind: "user",
  id: 999_999,
  login: "stranger",
  owner: null,
};

const anonymous = { InboxDomain: env.InboxDomain, token: undefined };

describe("the Inbox Domain's edge", () => {
  it("an Inbox never constructed answers 404 to every route and writes nothing", async () => {
    const id = 770_001;
    expect(
      (await refusal(InboxClient.get(anonymous, { accountId: id }))).status,
    ).toBe(404);
    expect((await send(id, owner(id), "GET", "/mutes")).status).toBe(404);
    expect(
      (
        await send(id, owner(id), "PUT", "/mutes/repo/acme%2Fatlas", {
          repo: "acme/atlas",
          label: "acme/atlas",
        })
      ).status,
    ).toBe(404);
    expect((await send(id, deleting, "DELETE", "/")).status).toBe(404);
    expect(await tablesOf(id)).toEqual([]);
  });

  it("construction without service claims for it is refused, and writes nothing", async () => {
    const id = 770_002;
    const def: Inbox.Def = { accountId: id, login: "ana" };
    // Through the client: no credential, so the edge's route refuses it.
    expect((await refusal(InboxClient.create(anonymous, def))).status).toBe(
      401,
    );
    expect((await send(id, owner(id), "POST", "/", def)).status).toBe(403);
    expect((await send(id, deleting, "POST", "/", def)).status).toBe(403);
    expect(await tablesOf(id)).toEqual([]);
  });

  it("construction names this Inbox's own account, once: 201, then 409; another account's is 400", async () => {
    const id = 770_003;
    const wrong = await send(id, construct, "POST", "/", {
      accountId: id + 1,
      login: "ben",
    });
    expect(wrong.status).toBe(400);
    expect(await tablesOf(id)).toEqual([]);
    expect(
      (await send(id, construct, "POST", "/", { accountId: id, login: "" }))
        .status,
    ).toBe(400);
    const made = await send(id, construct, "POST", "/", {
      accountId: id,
      login: "Ben",
    });
    expect(made.status).toBe(201);
    const entity = made.body as Inbox.Val;
    expect(entity.accountId).toBe(id);
    expect(entity.login).toBe("ben");
    expect(
      (await send(id, construct, "POST", "/", { accountId: id, login: "ben" }))
        .status,
    ).toBe(409);
    const read = await send(id, owner(id), "GET", "/");
    expect(read).toEqual({ status: 200, body: entity });
    expect((await send(id, stranger, "GET", "/")).status).toBe(403);
    expect((await send(id, undefined, "GET", "/")).status).toBe(401);
  });

  it("deletion is a service call for it, and leaves nothing", async () => {
    const id = 770_004;
    await send(id, construct, "POST", "/", { accountId: id, login: "cy" });
    expect((await send(id, owner(id), "DELETE", "/")).status).toBe(403);
    expect((await send(id, deleting, "DELETE", "/")).status).toBe(204);
    expect((await send(id, owner(id), "GET", "/")).status).toBe(404);
    expect((await send(id, deleting, "DELETE", "/")).status).toBe(404);
    expect(await tablesOf(id)).toEqual([]);
  });
});

describe("the Inbox's mutes", () => {
  it("muting keeps the first, a repository's mute holds whatever its case, and unmuting says whether it was", async () => {
    const id = 770_101;
    await send(id, construct, "POST", "/", { accountId: id, login: "dee" });
    const first = await send(id, owner(id), "PUT", "/mutes/repo/Acme%2FAtlas", {
      repo: "Acme/Atlas",
      label: "Acme/Atlas",
    });
    expect(first.status).toBe(200);
    const mute = first.body as Mute.Val;
    expect(mute.target).toBe("acme/atlas");
    // Again, under another case and label: the first stands, time and label.
    const again = await send(id, owner(id), "PUT", "/mutes/repo/acme%2Fatlas", {
      repo: "acme/atlas",
      label: "later",
    });
    expect(again).toEqual({ status: 200, body: mute });
    expect(
      await send(id, owner(id), "GET", "/mutes/repo/ACME%2FATLAS"),
    ).toEqual({
      status: 200,
      body: mute,
    });
    expect(
      (await send(id, owner(id), "DELETE", "/mutes/repo/acme%2Fatlas")).status,
    ).toBe(204);
    expect(
      (await send(id, owner(id), "DELETE", "/mutes/repo/acme%2Fatlas")).status,
    ).toBe(404);
    expect(
      (await send(id, owner(id), "GET", "/mutes/repo/acme%2Fatlas")).status,
    ).toBe(404);
  });

  it("a thread's mute is its key as given; only the owner or a service call reaches them", async () => {
    const id = 770_102;
    await send(id, construct, "POST", "/", { accountId: id, login: "eve" });
    const key = "Acme/atlas|Issue|12";
    const put = await send(
      id,
      owner(id),
      "PUT",
      "/mutes/thread/" + encodeURIComponent(key),
      { repo: "Acme/atlas", label: "Flaky test" },
    );
    expect((put.body as Mute.Val).target).toBe(key);
    expect((await send(id, stranger, "GET", "/mutes")).status).toBe(403);
    expect((await send(id, undefined, "GET", "/mutes")).status).toBe(401);
    expect(
      (
        await send(id, stranger, "PUT", "/mutes/repo/x%2Fy", {
          repo: "x/y",
          label: "x/y",
        })
      ).status,
    ).toBe(403);
    expect((await send(id, owner(id), "GET", "/mutes/other/x")).status).toBe(
      404,
    );
  });

  it("refuses what it can't keep, saying why: a label past the limit, a body without a repository", async () => {
    const id = 770_103;
    await send(id, construct, "POST", "/", { accountId: id, login: "fay" });
    const long = await send(id, owner(id), "PUT", "/mutes/repo/a%2Fb", {
      repo: "a/b",
      label: "x".repeat(1_025),
    });
    expect(long.status).toBe(400);
    const bare = await send(id, owner(id), "PUT", "/mutes/repo/a%2Fb", {
      label: "a/b",
    });
    expect(bare.status).toBe(400);
    expect((await send(id, owner(id), "GET", "/mutes")).body).toEqual({
      mutes: [],
    });
  });

  it("lists every mute, newest first, a page at a time, past the first page", async () => {
    const id = 770_104;
    await send(id, construct, "POST", "/", { accountId: id, login: "gil" });
    const count = PAGE + 25;
    for (let i = 0; i < count; i++)
      await send(id, owner(id), "PUT", "/mutes/repo/r%2F" + String(i), {
        repo: "r/" + String(i),
        label: "r/" + String(i),
      });
    const seen: string[] = [];
    let query = "";
    for (let pages = 0; pages < 5; pages++) {
      const page = (await send(id, owner(id), "GET", "/mutes" + query))
        .body as Mute.Page;
      seen.push(...page.mutes.map((m) => m.target));
      if (page.next === undefined) break;
      query =
        "?afterAt=" +
        String(page.next.createdAt) +
        "&afterKind=" +
        page.next.kind +
        "&afterTarget=" +
        encodeURIComponent(page.next.target);
    }
    expect(seen.length).toBe(count);
    expect(new Set(seen).size).toBe(count);
    expect((await send(id, owner(id), "GET", "/mutes?afterAt=1")).status).toBe(
      400,
    );
  });
});
