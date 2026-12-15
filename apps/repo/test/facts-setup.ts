// Every test file's fact store gets its schema first: a Tenant that ingests a repository queues a
// facts/write (src/tenant/facts), which must land somewhere.
import { env } from "cloudflare:workers";
import { beforeAll } from "vitest";
import { applyFacts } from "./directory.ts";

beforeAll(async () => {
  await applyFacts(env.facts);
});
