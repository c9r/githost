import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { restageWasm } from "../../scripts/wasm.ts";
import { PushService } from "../../tests/push/service.ts";
import { ImageHost } from "../../tests/images/service.ts";
import { buildView, VIEWS } from "./src/mcp/views/build.ts";

// The MCP views' pages (src/mcp/views/*.html) are generated, never committed, and the worker imports
// them: built here, in a fraction of a second, before any test loads them. Vitest caches each
// module's transform (node_modules/.vitest-cache) without regard to whether its imports exist, so
// one run with a page missing kept failing every later run, page or not.
for (const v of VIEWS) await buildView(v);

// The push service stand-in (tests/push/service.ts): the one origin tests reach, as a browser
// vendor's push service would be reached in production (test/push-e2e.test.ts).
const push = new PushService("https://push.test");
// An image host stand-in (tests/images/service.ts) for the image proxy (test/imageproxy.test.ts).
const images = new ImageHost("https://images.test");

// The wasm modules, restaged from the bin cache when a cleanup removed them (scripts/wasm.ts).
if (
  !existsSync(new URL("./build/wire.wasm", import.meta.url)) ||
  !existsSync(new URL("./build/commit.wasm", import.meta.url))
)
  restageWasm((s) => console.error(`[vitest] ${s}`));

export default defineConfig({
  // The Workers pool resolves `../build/wire.wasm` (and commit.wasm) from the wrong directory; pin them.
  // As a pattern: the plain string key stopped matching in some checkouts (the pool asks for
  // ../build/wire.wasm from apps/, Module not found), the pattern always does.
  resolve: {
    alias: ["wire", "commit"].map((m) => ({
      find: new RegExp(`^\\.\\./build/${m}\\.wasm$`),
      replacement: fileURLToPath(new URL(`./build/${m}.wasm`, import.meta.url)),
    })),
  },
  // A test here waits on what it awaits (a DO call, a queue handler, an alarm it runs), never on
  // a clock, so the timeout only says a test hung. The gate runs this suite beside a dozen others,
  // which stretches a test of 1-3 s past vitest's 5 s default (program
  // projects/platform/issues/ci-test-times-out-under-load.md): a minute, for every test.
  // test/d1-setup.ts: the directory's D1 schema, before each file (src/d1-schema.ts).
  test: { testTimeout: 60_000, setupFiles: ["./test/d1-setup.ts"] },
  plugins: [
    cloudflareTest({
      // cloudflare.config.ts, in vitest's mode ("test"), which the config builds as local: no
      // Containers, local batch sizes.
      config: true,
      miniflare: {
        // Tests reach no network: a fetch to anywhere outside the runtime (a webhook the queues
        // deliver, the engine or runner a unit test has no process for) fails here as a refused
        // connection would, without a DNS lookup or a socket.
        outboundService: (req: Request) => {
          if (new URL(req.url).origin === push.origin) return push.handle(req);
          if (new URL(req.url).origin === images.origin)
            return images.handle(req);
          throw new Error(`tests reach no network: ${req.method} ${req.url}`);
        },
        bindings: {
          ACCEPTANCE_TOKEN: "test-admin",
          INTERNAL_SECRET: "s",
          // No configured origin, as the tests were written for: they call http://h/…, and
          // cloudflare.config.ts declares serve's local origin, which the MCP host check holds them to.
          PUBLIC_ORIGIN: "",
          JOB_TOKEN_KEYS: JSON.stringify([
            { kid: "t1", key: btoa("k".repeat(32)) },
          ]),
          GITHOST_SCALE: process.env.GITHOST_SCALE ?? "",
          // A fixed VAPID pair for tests only (scripts/vapid-keys.ts makes real ones).
          VAPID_KEYS: JSON.stringify({
            publicKey:
              "BFhbxeFFakjVmFiz6woYE3_3UdwYOk-HT-3u9v6P9lHLawCRu648XVoaIMXkPvrr8z21CRUzeSmEFHUS8-8RkI0",
            privateKey: "qTX13wxzyXJmhQ3GdR15HB14zrKl38oznrR3fMUg2no",
          }),
          VAPID_SUBJECT: "mailto:push-tests@githost.test",
          PUSH_ORIGINS: push.origin,
          // Every invocation is held to its ceiling, as serve holds it (src/budget.ts, src/counted.ts).
          SUBREQUEST_BUDGET: "enforce",
          // Notifications fire as they arrive; test/slots.test.ts drives settling with its own times.
          NOTIFY_SETTLE: "0",
        },
      },
    }),
  ],
});
