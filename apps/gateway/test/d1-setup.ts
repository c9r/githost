// Every test file starts with the directory's D1 schema applied, as serve and a deploy apply it
// (src/d1-schema.ts): writes refuse ("upgrading") until it is. Idempotent: three queries once current.
import { env } from "cloudflare:test";
import { applyD1 } from "../src/d1-schema";

await applyD1(env.DB_ACCOUNTS, "accounts");
