// The Worker lib's workerd tests run beside: one Durable Object with SQLite storage, so a test
// reaches a real SqlStorage (runInDurableObject). It does nothing itself.
import { DurableObject } from "cloudflare:workers";

export class LibTestObject extends DurableObject {}

export default {
  fetch(): Response {
    return new Response("lib's test Worker", { status: 404 });
  },
};
