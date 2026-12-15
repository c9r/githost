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
}

class FakeRepoDomainBase extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = await request.text();
    const sent: Sent = {
      method: request.method,
      path: url.pathname + url.search,
      authorization: request.headers.get("Authorization"),
      body: text === "" ? null : JSON.parse(text),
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
      return Response.json({ createdAt: Date.now() }, { status: 201 });
    }
    // A delivery (repo's ingest): everything in the batch applied, so acked through its last seq.
    if (request.method === "POST" && url.pathname === "/replication/deliver") {
      const events: unknown =
        typeof sent.body === "object" && sent.body !== null
          ? Reflect.get(sent.body, "events")
          : undefined;
      const list: readonly unknown[] = Array.isArray(events) ? events : [];
      const last = list.at(-1);
      const seq: unknown =
        typeof last === "object" && last !== null
          ? Reflect.get(last, "seq")
          : 0;
      return Response.json({ acked: seq, refused: [] });
    }
    return new Response(null, { status: 204 });
  }
}

class FakeTenantDomain extends FakeRepoDomainBase {}
class FakeInboxDomain extends FakeRepoDomainBase {}
class FakeRepoDomain extends FakeRepoDomainBase {}
class FakeRunnerQueueDomain extends FakeRepoDomainBase {}

export type { Sent };
export {
  FakeInboxDomain,
  FakeRepoDomain,
  FakeRunnerQueueDomain,
  FakeTenantDomain,
};
