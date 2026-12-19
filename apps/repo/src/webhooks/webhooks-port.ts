// What the webhooks aspect calls outside the Domain: the githost-hook-deliveries queue, and the
// directory's accounts a delivery body names. Each call is one subrequest. Tests give fakes; the
// Worker gives webhooksPortFromEnv.
import type { D1Database, Queue } from "@cloudflare/workers-types";
import * as DirectoryRead from "@githost/directory/read";
import type { ForkNaming } from "@githost/github-shapes/pulls";
import {
  GITHOST_USER,
  JOB_USER,
  MODS_USER,
  type Account,
} from "@githost/github-shapes/users";
import type * as Webhooks from "./webhooks.ts";

/** At most this many messages go in one send (Workers Queue's sendBatch limit). */
const MAX_SEND = 100;

interface WebhooksPort {
  /** Queue deliveries: one sendBatch, at most MAX_SEND messages. */
  send(messages: readonly Webhooks.DeliveryMessage[]): Promise<void>;
  /**
   * Accounts and forks by id, with each fork's owner, in one D1 batch (at most the directory's
   * MAX_NAMED accounts and MAX_LOOKUP forks); an id not found is left out.
   */
  names(
    ids: readonly number[],
    forks: readonly number[],
  ): Promise<WebhookNames>;
}

interface WebhookNames {
  readonly people: ReadonlyMap<number, Account>;
  readonly forks: ReadonlyMap<number, ForkNaming>;
}

function webhooksPortFromEnv(env: {
  readonly HookDeliveriesQueue: Queue;
  readonly directory: D1Database;
}): WebhooksPort {
  return {
    async send(messages) {
      if (messages.length === 0) return;
      if (messages.length > MAX_SEND)
        throw new Error("at most " + String(MAX_SEND) + " deliveries a send");
      await env.HookDeliveriesQueue.sendBatch(
        messages.map((body) => ({ body, contentType: "json" as const })),
      );
    },
    async names(ids, forkIds) {
      const named = await DirectoryRead.namedByIdsWithRepos(
        DirectoryRead.reads(env.directory),
        ids,
        forkIds,
      );
      const out = new Map<number, Account>();
      const forks = new Map<number, ForkNaming>();
      for (const [id, r] of named.repos) {
        forks.set(id, { id, owner: r.owner, name: r.name, ownerId: r.ownerId });
        out.set(r.ownerId, {
          id: r.ownerId,
          login: r.owner,
          type: r.ownerType,
        });
      }
      for (const [id, a] of named.accounts)
        out.set(
          id,
          id === DirectoryRead.JOB_ID
            ? JOB_USER
            : id === DirectoryRead.GITHOST_ID
              ? GITHOST_USER
              : id === DirectoryRead.MODS_ID
                ? MODS_USER
                : { id, login: a.login, type: a.type },
        );
      for (const [id, g] of named.agents)
        out.set(id, {
          id,
          login: g.login,
          type: "Bot",
          owner: { login: g.owner, type: g.ownerType },
        });
      return { people: out, forks };
    },
  };
}

export type { WebhooksPort as Port, WebhookNames as Names };
export { MAX_SEND, webhooksPortFromEnv as portFromEnv };
