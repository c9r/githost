// The packs frame: a head git accepted reads back whole, however its JSON outgrows the pkt-lines.
import { describe, expect, it } from "vitest";
import { MAX_HEAD_BYTES, readFrame } from "../src/packs/frame.ts";
import { frame } from "../src/packs/packs-client.ts";
import type { ReceiveHead } from "../src/packs/packs.ts";

/** git's cap on a push's command list, in pkt-lines (apps/git/src/protocol.ts MAX_RECEIVE_HEAD). */
const MAX_RECEIVE_HEAD = 1024 * 1024;

describe("packs frame", () => {
  it("reads the head of the longest command list git sends, though its JSON is larger", async () => {
    const old = "1".repeat(40);
    const next = "2".repeat(40);
    const commands: ReceiveHead["commands"] = [];
    let pkt = 4;
    for (let i = 0; ; i += 1) {
      const ref = "refs/tags/v" + String(i).padStart(6, "0");
      const line = 4 + old.length + 1 + next.length + 1 + ref.length + 1;
      if (pkt + line > MAX_RECEIVE_HEAD) break;
      pkt += line;
      commands.push({ ref, old, new: next });
    }
    const head: ReceiveHead = {
      repo: { owner: "acme", name: "widgets" },
      commands,
      declared: null,
      options: { atomic: false, pushOptions: [], quiet: false, agent: null },
    };
    const json = new TextEncoder().encode(JSON.stringify(head)).byteLength;
    expect(json).toBeGreaterThan(MAX_RECEIVE_HEAD);
    expect(json).toBeLessThan(MAX_HEAD_BYTES);
    const { body } = frame(head, null);
    const read = await readFrame(body);
    expect(read.head).toEqual(head);
  });
});
