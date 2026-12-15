// The pending pages (src/lib/pending-pages.ts) are exactly the pages that still reach the gateway's
// API, read from the source (gateway-pages.ts): a page ported onto auth's and repo's clients
// leaves the list, and no served page can reach the gateway web no longer binds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PENDING_PAGES } from "../src/lib/pending-pages.ts";
import { gatewayPages } from "./gateway-pages.ts";

void test("the pending pages are the pages that still reach the gateway", () => {
  const reach = gatewayPages();
  const served = [...reach].filter((r) => !PENDING_PAGES.has(r));
  const ported = [...PENDING_PAGES].filter((r) => !reach.has(r));
  assert.deepEqual(
    { servedButReachesTheGateway: served, listedButPorted: ported },
    { servedButReachesTheGateway: [], listedButPorted: [] },
  );
});

void test("the shell, the docs and the status pages are served", () => {
  for (const r of ["/404", "/429", "/500", "/docs/[...slug]", "/changelog"])
    assert.ok(!PENDING_PAGES.has(r), r);
});
