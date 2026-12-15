// Framed bodies (src/framing.ts): what EngineDomain reads from repo, and what it writes for the
// native engine, which reads the command list with git's own parser (crates/wire receive_commands).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { commandList, nativeHead } from "../src/framing.ts";

const dec = new TextDecoder();

const A = "a".repeat(40);
const B = "b".repeat(40);
const Z = "0".repeat(40);

void describe("framing", () => {
  void it("writes the command list as git does: one pkt-line each, then a flush", () => {
    const list = dec.decode(
      commandList([
        { ref: "refs/heads/main", old: A, new: B },
        { ref: "refs/heads/gone", old: B, new: Z },
      ]),
    );
    assert.equal(
      list,
      `0066${A} ${B} refs/heads/main\n0066${B} ${Z} refs/heads/gone\n0000`,
    );
  });

  void it("writes the native head: its length, then the packs and grants", () => {
    const h = nativeHead(["r7/1.pack"], new Map([["r3", "g"]]));
    const n = new DataView(h.buffer).getUint32(0);
    assert.equal(n, h.byteLength - 4);
    assert.deepEqual(JSON.parse(dec.decode(h.subarray(4))), {
      packs: ["r7/1.pack"],
      egress_grants: { r3: "g" },
    });
  });
});
