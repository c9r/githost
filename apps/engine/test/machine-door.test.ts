// The machine door's relay (machine-door.ts): what reaches githostd's door, and what comes back. A shell's
// WebSocket relay is seen live; these hold the parts a page could otherwise bend.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DOOR_HEADER,
  VISIT_IDLE_MS,
  Visits,
  allowed,
  doorUrl,
  isMachineOp,
  mayOpenHolding,
  newDoorKey,
  relay,
  type DoorPort,
} from "../src/machine-door.ts";

void describe("machine door", () => {
  void it("passes on only the door's own ops and query names", () => {
    assert.ok(
      isMachineOp("ls") &&
        isMachineOp("shell") &&
        isMachineOp("tunnel") &&
        isMachineOp("file"),
    );
    assert.ok(!isMachineOp("rm") && !isMachineOp("../ls"));
    assert.ok(
      allowed("file", "PUT") &&
        !allowed("ls", "PUT") &&
        !allowed("file", "DELETE"),
    );
    assert.equal(
      doorUrl(
        "file",
        new URLSearchParams("path=a/b.md&offset=-10&agent=o/n&evil=1"),
      ),
      "http://door/file?path=a%2Fb.md&offset=-10",
    );
    assert.equal(
      doorUrl("lately", new URLSearchParams("")),
      "http://door/lately",
    );
  });

  void it("makes a fresh 256-bit key each time", () => {
    const a = newDoorKey();
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.notEqual(a, newDoorKey());
  });

  void it("sends the key, drops the caller's credentials, and passes back only the file's headers", async () => {
    let seen: { url: string; init: RequestInit | undefined } | undefined;
    const port: DoorPort = {
      async fetch(url, init) {
        seen = { url, init };
        return new Response("bytes", {
          headers: { "x-size": "5", "set-cookie": "a=b", "x-other": "1" },
        });
      },
    };
    const visits = new Visits();
    const res = await relay(
      port,
      "k",
      "file",
      new Request("https://container/machine/file?path=x", {
        headers: { authorization: "Bearer seal", cookie: "c=d" },
      }),
      visits,
      () => 1_000,
      () => new Response(null, { status: 500 }),
    );
    assert.equal(await res.text(), "bytes");
    assert.equal(res.headers.get("x-size"), "5");
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(res.headers.get("x-other"), null);
    const headers = new Headers(seen?.init?.headers);
    assert.equal(headers.get(DOOR_HEADER), "k");
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("cookie"), null);
    assert.equal(seen?.url, "http://door/file?path=x");
    assert.ok(visits.under(1_000 + VISIT_IDLE_MS - 1));
    assert.ok(!visits.under(1_000 + VISIT_IDLE_MS));
  });

  void it("carries a file's digest both ways, and the door's refusal of a damaged one", async () => {
    const digest = "sha-256=:EUvRUfj7DFhkLSFw2krn18V5dyYKwsyJBTBsq2sqyrw=:";
    let sent: Headers | undefined;
    const call = (answer: Response, init: RequestInit): Promise<Response> =>
      relay(
        {
          async fetch(_url, passed) {
            sent = new Headers(passed?.headers);
            return answer;
          },
        },
        "k",
        "file",
        new Request("https://container/machine/file?path=x", init),
        new Visits(),
        () => 1_000,
        () => new Response(null, { status: 500 }),
      );
    const read = await call(
      new Response("234", { headers: { "content-digest": digest } }),
      {},
    );
    assert.equal(read.headers.get("content-digest"), digest);
    const refused = await call(
      Response.json({ type: "damaged" }, { status: 422 }),
      { method: "PUT", body: "2x4", headers: { "content-digest": digest } },
    );
    assert.equal(sent?.get("content-digest"), digest);
    assert.equal(refused.status, 422);
    assert.deepEqual(await refused.json(), { type: "damaged" });
  });

  void it("counts an open shell as a visit however long it's quiet", () => {
    const visits = new Visits();
    visits.opened(0);
    assert.ok(visits.under(10 * VISIT_IDLE_MS));
    visits.closed(5);
    assert.ok(!visits.under(5 + VISIT_IDLE_MS));
  });

  void it("opens a machine holding a person's own secrets for that person alone", () => {
    // Holding none: whoever auth let in.
    assert.ok(mayOpenHolding(undefined, "8"));
    assert.ok(mayOpenHolding(undefined, null));
    // Holding person 7's: 7 only, said plainly.
    assert.ok(mayOpenHolding(7, "7"));
    for (const by of ["8", null, "", "07", "7.0", "-7", "7 ", "x"])
      assert.ok(!mayOpenHolding(7, by), String(by));
    // A record that isn't a person's id refuses everyone.
    assert.ok(!mayOpenHolding("7", "7"));
    assert.ok(!mayOpenHolding(null, "7"));
  });
});
