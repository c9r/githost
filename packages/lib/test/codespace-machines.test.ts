import { test } from "node:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { AGENT_SIZES } from "../src/agent-size.ts";
import {
  CODESPACE_MACHINES,
  largerSize,
  machineOf,
  sizeMeeting,
} from "../src/codespace-machines.ts";

void test("one machine per size, smallest first, in GitHub's shape", () => {
  deepStrictEqual(
    CODESPACE_MACHINES.map((m) => m.name),
    [...AGENT_SIZES],
  );
  deepStrictEqual(machineOf("standard-4"), {
    name: "standard-4",
    display_name: "4-core, 12 GB RAM, 20 GB storage",
    operating_system: "linux",
    storage_in_bytes: 20e9,
    memory_in_bytes: 12 * 2 ** 30,
    cpus: 4,
    prebuild_availability: null,
  });
  for (const m of CODESPACE_MACHINES) ok(Number.isInteger(m.cpus), m.name);
  strictEqual(
    machineOf("standard-1").display_name,
    "½-core, 4 GB RAM, 8 GB storage",
  );
  strictEqual(machineOf("standard-1").cpus, 1);
});

void test("sizeMeeting: the smallest that meets, else the largest unmet", () => {
  deepStrictEqual(sizeMeeting({}), { size: "standard-1", met: true });
  deepStrictEqual(sizeMeeting({ cpus: 0.5 }), {
    size: "standard-1",
    met: true,
  });
  deepStrictEqual(sizeMeeting({ cpus: 2, storage: 12e9 }), {
    size: "standard-3",
    met: true,
  });
  deepStrictEqual(sizeMeeting({ memory: 64 * 2 ** 30 }), {
    size: "standard-4",
    met: false,
  });
  strictEqual(largerSize("standard-2", "standard-3"), "standard-3");
  strictEqual(largerSize("standard-4", "standard-1"), "standard-4");
});
