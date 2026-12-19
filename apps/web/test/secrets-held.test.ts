// What a secret's save says of its held-back setting (src/lib/secrets/held.ts). Clearing it puts the value in
// machines, so a form that didn't offer the choice must say nothing of it, whatever the form held.
import { deepStrictEqual } from "node:assert";
import { it } from "node:test";
import { heldToSend } from "../src/lib/secrets/held.ts";

const HAD = {
  hosts: ["api.example.com"],
  headers: [{ header: "x-key", how: "raw" }],
  calls: null,
};

void it("says nothing when the choice wasn't offered, so a secret that's held back stays so", () => {
  for (const had of [HAD, null])
    for (const held of [true, false])
      for (const hosts of [[], ["api.example.com"], ["other.example.com"]]) {
        const sent = heldToSend({ offered: false, held, hosts, had });
        deepStrictEqual(sent, {});
        // Not a null or an undefined under the key either: absent is what keeps it.
        deepStrictEqual("heldBack" in sent, false);
      }
});

void it("clears it only when offered and not chosen", () => {
  deepStrictEqual(
    heldToSend({ offered: true, held: false, hosts: [], had: HAD }),
    { heldBack: null },
  );
});

void it("leaves it alone with the same hosts, and keeps its headers and calls with others", () => {
  deepStrictEqual(
    heldToSend({ offered: true, held: true, hosts: HAD.hosts, had: HAD }),
    {},
  );
  deepStrictEqual(
    heldToSend({
      offered: true,
      held: true,
      hosts: ["other.example.com"],
      had: HAD,
    }),
    { heldBack: { ...HAD, hosts: ["other.example.com"] } },
  );
});
