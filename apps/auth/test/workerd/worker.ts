// The test pool's entry: auth's Worker as it ships, beside fakes of the repo Domains it calls
// (vitest.config.ts binds them under repo's binding names). A fake answers a construction as its
// contract does (201, then 409 `constructed`) and keeps every request it was sent, in order, for
// the test to read (sentTo). It decides nothing else: what repo does with a request is repo's suite.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../../src/cloudflare.ts";

export { AccountDomain } from "../../src/account/account-domain.ts";
export { default } from "../../src/index.ts";

/** One request a fake was sent. */
interface Sent {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly body: unknown;
  /** Who a machine call says it's by (x-githost-by), when it says. */
  readonly by?: string;
  /** A file's digest (RFC 9530), when a machine call carries one. */
  readonly digest?: string;
}

class FakeRepoDomainBase extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = await request.text();
    const sent: Sent = {
      method: request.method,
      path: url.pathname + url.search,
      authorization: request.headers.get("Authorization"),
      // A file put in a machine is its own bytes, kept as text; every other body is JSON.
      body:
        text === ""
          ? null
          : url.pathname === "/machine/file"
            ? text
            : JSON.parse(text),
      ...(request.headers.has("content-digest")
        ? { digest: request.headers.get("content-digest") ?? "" }
        : {}),
      ...(request.headers.has("x-githost-by")
        ? { by: request.headers.get("x-githost-by") ?? "" }
        : {}),
    };
    const before = (await this.ctx.storage.get<Sent[]>("sent")) ?? [];
    await this.ctx.storage.put("sent", [...before, sent]);
    if (request.method === "POST" && url.pathname === "/") {
      if ((await this.ctx.storage.get<boolean>("constructed")) === true)
        return Response.json(
          { type: "constructed", message: "Already constructed" },
          { status: 409 },
        );
      await this.ctx.storage.put("constructed", true);
      // An organization's Tenant: its first owner is its one member (whichMembers below).
      const firstOwner: unknown =
        typeof sent.body === "object" && sent.body !== null
          ? Reflect.get(sent.body, "firstOwner")
          : null;
      if (typeof firstOwner === "number")
        await this.ctx.storage.put("owners", [firstOwner]);
      return Response.json({ createdAt: Date.now() }, { status: 201 });
    }
    // A delivery (repo's ingest), answered as the Tenant does: a batch that follows on the stream's
    // last ack is applied whole; one that doesn't is answered with where to resend from. A test may
    // make the next delivery fail (deliverFails: true, or how many), with a Retry-After
    // (deliverRetryAfter, seconds), or move the stream's ack (ackOf).
    if (request.method === "POST" && url.pathname === "/replication/deliver") {
      const fails = await this.ctx.storage.get<boolean | number>(
        "deliverFails",
      );
      if (fails === true || (typeof fails === "number" && fails > 0)) {
        if (typeof fails === "number" && fails > 1)
          await this.ctx.storage.put("deliverFails", fails - 1);
        else await this.ctx.storage.delete("deliverFails");
        const after = await this.ctx.storage.get<number>("deliverRetryAfter");
        return Response.json(
          { type: "unavailable", message: "The Tenant is down" },
          {
            status: 503,
            headers:
              after === undefined ? {} : { "Retry-After": String(after) },
          },
        );
      }
      const body =
        typeof sent.body === "object" && sent.body !== null ? sent.body : {};
      const stream: unknown = Reflect.get(body, "stream");
      const id: unknown =
        typeof stream === "object" && stream !== null
          ? Reflect.get(stream, "id")
          : undefined;
      const events: unknown = Reflect.get(body, "events");
      const seqs = (Array.isArray(events) ? events : []).map((e: unknown) =>
        typeof e === "object" && e !== null ? Number(Reflect.get(e, "seq")) : 0,
      );
      const key = "ack:" + String(id);
      const acked = (await this.ctx.storage.get<number>(key)) ?? 0;
      if (seqs[0] !== acked + 1)
        return Response.json({ resendFrom: acked + 1 });
      const last = seqs.at(-1) ?? acked;
      await this.ctx.storage.put(key, last);
      return Response.json({ acked: last, refused: [] });
    }
    // The listing rows auth's lists read each agent's state from, as the home Tenant answers them: of
    // the ids asked, those a test stored (`listing`, by id), in the order asked; none stored, none.
    if (request.method === "GET" && url.pathname === "/agents/listing/rows") {
      const stored =
        (await this.ctx.storage.get<Record<string, unknown>>("listing")) ?? {};
      const ids = (url.searchParams.get("ids") ?? "").split(",");
      return Response.json({
        agents: ids.flatMap((id) => (id in stored ? [stored[id]] : [])),
      });
    }
    // whichMembers, as the Tenant answers it: of the ids asked, its members and its owners. An
    // organization's are its first owner and those a test adds (`owners`, `members`).
    if (request.method === "POST" && url.pathname === "/reach/members/which") {
      const ids: unknown =
        typeof sent.body === "object" && sent.body !== null
          ? Reflect.get(sent.body, "ids")
          : [];
      const asked = Array.isArray(ids) ? ids : [];
      const owners = (await this.ctx.storage.get<number[]>("owners")) ?? [];
      const members = [
        ...owners,
        ...((await this.ctx.storage.get<number[]>("members")) ?? []),
      ];
      return Response.json({
        members: asked.filter((id) => members.includes(Number(id))),
        owners: asked.filter((id) => owners.includes(Number(id))),
        // auth asks as a service: no caller of its own.
        caller: null,
      });
    }
    // Where an agent was given a saved key, as its home answers it, from what a test stored (`keyed`: the
    // agents given one, and those above them), or down (`down`), once.
    if (
      request.method === "GET" &&
      url.pathname.startsWith("/reach/agent-keys/")
    ) {
      if ((await this.ctx.storage.get<boolean>("down")) === true) {
        await this.ctx.storage.delete("down");
        return Response.json(
          { type: "unavailable", message: "The Tenant is down" },
          { status: 503 },
        );
      }
      const keyed = await this.ctx.storage.get<{
        given: number[];
        above: number[];
      }>("keyed");
      const id = Number(url.pathname.split("/").at(-1));
      return Response.json({
        repoIds: keyed?.given.includes(id) === true ? [1] : [],
        more: false,
        below: keyed?.above.includes(id) === true,
      });
    }
    // teamsWhich, as the Tenant answers it: of the slugs asked, the teams a test stored (`teams`).
    if (request.method === "POST" && url.pathname === "/reach/teams/which") {
      const slugs: unknown =
        typeof sent.body === "object" && sent.body !== null
          ? Reflect.get(sent.body, "slugs")
          : [];
      const teams = (await this.ctx.storage.get<string[]>("teams")) ?? [];
      return Response.json({
        teams: (Array.isArray(slugs) ? slugs : [])
          .map((s: unknown) => String(s))
          .filter((slug) => teams.includes(slug))
          .map((slug, i) => ({ slug, teamId: i + 1 })),
      });
    }
    // The Tenant's repository listing, from what a test stored (`repos`: {repoId, ownerId}),
    // filtered by ?ownerId= and paged by ?limit=, the cursor an index.
    if (request.method === "GET" && url.pathname === "/directory/repos") {
      const all =
        (await this.ctx.storage.get<{ repoId: number; ownerId: number }[]>(
          "repos",
        )) ?? [];
      const owner = url.searchParams.get("ownerId");
      const mine = all.filter(
        (r) => owner === null || r.ownerId === Number(owner),
      );
      const from = Number(url.searchParams.get("cursor") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const page = mine.slice(from, from + limit);
      const next = from + limit < mine.length ? String(from + limit) : null;
      return Response.json({ repos: page, next });
    }
    // The payer's usage, as the Tenant answers it: the limits it was last delivered, and the
    // counters a test stored (`usage`), else none used.
    if (request.method === "GET" && url.pathname === "/usage") {
      const usage = (await this.ctx.storage.get<object>("usage")) ?? {
        storageBytes: 0,
        reservedBytes: 0,
        repoCount: 0,
        ciSeconds: 0,
        period: new Date().toISOString().slice(0, 7),
        engineSeconds: 0,
      };
      return Response.json({
        limits: { unlimited: true, plan: "none" },
        usage,
        warnings: [],
      });
    }
    // An org's members, owners only with ?role=owner, by account id after ?after=, as the Tenant
    // pages them: its first owner and those a test adds (`owners`).
    if (request.method === "GET" && url.pathname === "/reach/members") {
      const owners = (await this.ctx.storage.get<number[]>("owners")) ?? [];
      const after = Number(url.searchParams.get("after") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "30");
      const rest = [...owners].sort((a, b) => a - b).filter((id) => id > after);
      const page = rest.slice(0, limit);
      return Response.json({
        members: page.map((accountId) => ({
          accountId,
          role: "owner",
          state: "active",
        })),
        next: rest.length > limit ? (page.at(-1) ?? null) : null,
        cursor: null,
        total: owners.length,
      });
    }
    // How a repository keeps its sessions' transcripts: the days a test stored (`transcriptDays`), why its
    // config didn't parse (`configError`),
    // or down (`down`), once.
    if (request.method === "GET" && url.pathname === "/record/transcripts") {
      if ((await this.ctx.storage.get<boolean>("down")) === true) {
        await this.ctx.storage.delete("down");
        return Response.json(
          { type: "unavailable", message: "The repository is down" },
          { status: 503 },
        );
      }
      return Response.json({
        days: (await this.ctx.storage.get<number>("transcriptDays")) ?? null,
        error: (await this.ctx.storage.get<string>("configError")) ?? null,
      });
    }
    // A role's guide, as the program has it: the roles a test stored (`roles`, name to text); 422
    // without one, 404 to anyone it hides from (`hidden`), or down (`down`), once; its kit (`kit`). `askedOn` keeps
    // the acting claims it was asked with.
    // Whether a start may read a role's guide, without reading it: 404 to anyone it hides from
    // (`hidden`).
    if (request.method === "GET" && url.pathname === "/record/guide/check") {
      if ((await this.ctx.storage.get<boolean>("hidden")) === true)
        return Response.json(
          { type: "not-found", message: "Not found" },
          { status: 404 },
        );
      return new Response(null, { status: 204 });
    }
    // A repository's devcontainer.json, as a start reads it: what a test stored (`devcontainer`), else
    // none. `devcontainerFor` keeps whom it was read for.
    if (request.method === "GET" && url.pathname === "/record/devcontainer") {
      await this.ctx.storage.put("devcontainerFor", {
        owner: url.searchParams.get("owner"),
        agent: url.searchParams.get("agent"),
        agentOwner: url.searchParams.get("agentOwner"),
      });
      return Response.json(
        (await this.ctx.storage.get<unknown>("devcontainer")) ?? null,
      );
    }
    if (request.method === "GET" && url.pathname === "/record/guide") {
      if ((await this.ctx.storage.get<boolean>("down")) === true) {
        await this.ctx.storage.delete("down");
        return Response.json(
          { type: "unavailable", message: "The repository is down" },
          { status: 503 },
        );
      }
      if ((await this.ctx.storage.get<boolean>("hidden")) === true)
        return Response.json(
          { type: "not-found", message: "Not found" },
          { status: 404 },
        );
      // Who it was read for, from auth's queue: the starter's owner.
      await this.ctx.storage.put("guideFor", {
        owner: url.searchParams.get("owner"),
      });
      const role = url.searchParams.get("role") ?? "";
      const roles =
        (await this.ctx.storage.get<Record<string, string>>("roles")) ?? {};
      const text = roles[role];
      if (text === undefined)
        return Response.json(
          { type: "no-role", message: `there's no roles/${role}.md on main` },
          { status: 422 },
        );
      return Response.json({
        role,
        commit: "c".repeat(40),
        files: [`roles/${role}.md`],
        cut: false,
        text,
        kit: (await this.ctx.storage.get<unknown>("kit")) ?? null,
        runsOn: await this.ctx.storage.get<unknown>("runsOn"),
      });
    }
    // An Inbox's open work, from what a test stored (`openWork`: {repoId, key}), paged by ?limit=,
    // the cursor an index.
    if (request.method === "GET" && url.pathname === "/open-work") {
      const all =
        (await this.ctx.storage.get<{ repoId: number; key: string }[]>(
          "openWork",
        )) ?? [];
      const from = Number(url.searchParams.get("cursor") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const page = all.slice(from, from + limit);
      return Response.json({
        items: page.map((i) => ({
          ...i,
          kind: "issue",
          title: "Item " + i.key,
          authorId: null,
          updatedAt: 1,
        })),
        next: from + limit < all.length ? String(from + limit) : null,
      });
    }
    // A retired agent's work handed back here: one item each visit, more while a test's count
    // (`work`) lasts.
    if (request.method === "POST" && url.pathname === "/hand-back") {
      // A hand-back that fails every time (`failing`), as one item's refused write made it live.
      if ((await this.ctx.storage.get<boolean>("failing")) === true)
        return Response.json(
          { type: "internal", message: "the hand-back failed" },
          { status: 500 },
        );
      const left = (await this.ctx.storage.get<number>("work")) ?? 1;
      await this.ctx.storage.put("work", Math.max(left - 1, 0));
      return Response.json({
        handed: left > 0 ? 1 : 0,
        // What its creator may not have there, when a test says so (`unreached`).
        unreached:
          left > 0 &&
          (await this.ctx.storage.get<boolean>("unreached")) === true
            ? 1
            : 0,
        more: left > 1,
      });
    }
    // An agent's spend on an issue there (POST /spend/goal): kept, unless a test set `refuseSpend`.
    if (request.method === "POST" && url.pathname === "/spend/goal")
      return Response.json({
        accepted: (await this.ctx.storage.get<boolean>("refuseSpend")) !== true,
      });
    // An agent's spend in a rule's sessions there (POST /spend/rule): kept.
    if (request.method === "POST" && url.pathname === "/spend/rule")
      return new Response(null, { status: 204 });
    // A repository's transfer: the row, as Repo answers it (the fake keeps no row).
    if (request.method === "POST" && url.pathname === "/transfer")
      return Response.json(sent.body);
    // RunnerQueue's revoke: 204, or 503 once when a test set `revokeDown`.
    if (request.method === "POST" && url.pathname === "/revoke") {
      if ((await this.ctx.storage.get<boolean>("revokeDown")) === true) {
        await this.ctx.storage.delete("revokeDown");
        return Response.json(
          { type: "unavailable", message: "The queue is down" },
          { status: 503 },
        );
      }
      return new Response(null, { status: 204 });
    }
    // RunnerQueue's enqueue: a job id, or the refusal a test set (`refuse`, a refusal's type; or
    // `status`, any status), once.
    if (request.method === "POST" && url.pathname === "/jobs") {
      if ((await this.ctx.storage.get<boolean>("down")) === true) {
        await this.ctx.storage.delete("down");
        return Response.json(
          { type: "unavailable", message: "The queue is down" },
          { status: 503 },
        );
      }
      const status = await this.ctx.storage.get<number>("status");
      if (status !== undefined) {
        await this.ctx.storage.delete("status");
        return Response.json(
          {
            type: "status-" + String(status),
            message: "Answered " + String(status),
          },
          { status },
        );
      }
      const refusal = await this.ctx.storage.get<string>("refuse");
      if (refusal !== undefined) {
        await this.ctx.storage.delete("refuse");
        return Response.json(
          { type: refusal, message: "Refused: " + refusal },
          { status: 409 },
        );
      }
      return Response.json(
        { jobId: "j" + String(before.length) },
        {
          status: 201,
        },
      );
    }
    // A codespace's stop, as a container's queue answers it: asked down, so it's going.
    if (request.method === "POST" && url.pathname === "/machine/down")
      return Response.json({ stopping: true });
    return new Response(null, { status: 204 });
  }
}

class FakeTenantDomain extends FakeRepoDomainBase {}
class FakeInboxDomain extends FakeRepoDomainBase {}
class FakeRepoDomain extends FakeRepoDomainBase {}
class FakeRunnerQueueDomain extends FakeRepoDomainBase {}

/** An account's keys object: whether it keeps a model credential, as a test set (`kept`; none), or `down`. */
class FakeKeysDomain extends FakeRepoDomainBase {
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/codespaces/claude/kept")
      return super.fetch(request);
    if ((await this.ctx.storage.get<boolean>("down")) === true)
      return Response.json(
        { type: "unavailable", message: "The keys object is down" },
        { status: 503 },
      );
    return Response.json(
      (await this.ctx.storage.get("kept")) ?? { kept: false },
    );
  }
}

export type { Sent };
export {
  FakeInboxDomain,
  FakeKeysDomain,
  FakeRepoDomain,
  FakeRunnerQueueDomain,
  FakeTenantDomain,
};
