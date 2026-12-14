// A suite holding a serve slot (tests/build/serve-slots.test.ts): `node serve-slots-child.ts
// <events file> <name> <hold ms>`, with GITHOST_SERVE_SLOTS and GITHOST_SERVE_SLOTS_DIR set. It
// takes a slot twice, as a suite starting two serves does, holds it for <hold ms>, and appends
// "<name> took" and "<name> done" to the events file.
import { appendFileSync } from "node:fs";
import { serveSlot } from "../../scripts/serve-slots.ts";

const [events, name, hold] = process.argv.slice(2);
if (events === undefined || name === undefined || hold === undefined)
  throw new Error(
    "usage: node serve-slots-child.ts <events file> <name> <hold ms>",
  );
await serveSlot((l) => appendFileSync(events, `${name} said ${l}\n`));
await serveSlot(); // A second serve in the same suite: no second slot, no wait.
appendFileSync(events, `${name} took\n`);
await new Promise((r) => setTimeout(r, Number(hold)));
appendFileSync(events, `${name} done\n`);
