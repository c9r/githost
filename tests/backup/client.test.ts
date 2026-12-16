// `node --test tests/backup/client.test.ts`: backup.ts's client against a local server that misbehaves
// as try.githost.ai did in the restore drill (projects/selfhost/notebooks/restore-plan.md in the
// program repository): an upload answered 429, and an upload that never answered, which hung a whole
// restore for 40 minutes before the client had a limit.
import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { answerWithin, client, tablePages } from "../../scripts/backup.ts";

/** A server that answers the nth request to it with `answer(n, body)`, and what each request carried. */
async function serve(
  answer: (n: number, body: Buffer, res: ServerResponse) => void,
): Promise<{
  base: string;
  seen: { method: string; body: Buffer }[];
  close: () => Promise<void>;
}> {
  const seen: { method: string; body: Buffer }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const body = Buffer.concat(parts);
      seen.push({ method: req.method ?? "", body });
      answer(seen.length, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

void test("an upload answered 429 is sent again, whole, and succeeds", async () => {
  const s = await serve((n, _body, res) => {
    if (n === 1) res.writeHead(429, { "retry-after": "0" }).end("busy");
    else res.writeHead(200).end("{}");
  });
  try {
    const body = Buffer.from("pack bytes");
    const r = await client(s.base, "t").req("PUT", "/restore/x/object?path=p", {
      raw: body,
    });
    assert.equal(r.status, 200);
    assert.equal(s.seen.length, 2);
    assert.deepEqual(
      s.seen.map((x) => x.body.toString()),
      ["pack bytes", "pack bytes"],
    );
  } finally {
    await s.close();
  }
});

void test("an upload that never answers is given up on in time and sent again", async () => {
  const s = await serve((n, _body, res) => {
    if (n === 1) return; // never answers
    res.writeHead(200).end("{}");
  });
  try {
    const t0 = Date.now();
    const r = await client(s.base, "t", () => 200).req(
      "PUT",
      "/restore/x/object?path=p",
      {
        raw: Buffer.from("x"),
      },
    );
    assert.equal(r.status, 200);
    assert.equal(s.seen.length, 2);
    assert.ok(
      Date.now() - t0 < 10_000,
      "retried within the limit and backoff, not hung",
    );
  } finally {
    await s.close();
  }
});

void test("a POST that never answers isn't sent twice: it fails", async () => {
  const s = await serve(() => undefined);
  try {
    await assert.rejects(
      client(s.base, "t", () => 200).req("POST", "/api/admin/repos", {
        body: {},
      }),
    );
    assert.equal(s.seen.length, 1);
  } finally {
    await s.close();
  }
});

void test("the limit grows with the body: a minute, plus 64 KiB a second", () => {
  assert.equal(answerWithin(0), 60_000);
  assert.equal(answerWithin(64 << 20), 60_000 + 1024 * 1000);
});

void test("a table's restore pages hold at most 5,000 rows and 2 MiB, and lose none", () => {
  // The drill's case: 11,915 small rows, under 2 MiB together, that went as one page and were refused.
  const small = Array.from({ length: 11_915 }, (_, i) => JSON.stringify([i]));
  const pages = [...tablePages(small)];
  assert.deepEqual(
    pages.map((p) => p.length),
    [5_000, 5_000, 1_915],
  );
  assert.deepEqual(
    pages.flat(),
    small.map((l): unknown => JSON.parse(l)),
  );
  // Large rows: the bytes bound first, and a row larger than a page still goes, alone.
  const big = ["x".repeat(30), "y".repeat(30), "z".repeat(100)].map((s) =>
    JSON.stringify([s]),
  );
  assert.deepEqual(
    [...tablePages(big, 70)].map((p) => p.length),
    [2, 1],
  );
  assert.deepEqual([...tablePages([])], []);
});

void test("a body that stops coming fails in time rather than hanging", async () => {
  const s = await serve((_n, _body, res) => {
    res.writeHead(200, { "content-length": "100" });
    res.write("only part of it"); // and never the rest
  });
  try {
    const t0 = Date.now();
    const r = await client(s.base, "t", () => 300).req(
      "GET",
      "/export/x/object?path=p",
    );
    await assert.rejects(r.arrayBuffer());
    assert.ok(Date.now() - t0 < 5_000, "failed within the quiet limit");
  } finally {
    await s.close();
  }
});

void test("a body that keeps coming isn't cut off, however long it takes", async () => {
  const s = await serve((_n, _body, res) => {
    res.writeHead(200, { "content-length": "6" });
    let n = 0;
    const tick = setInterval(() => {
      res.write("x");
      if (++n === 6) {
        clearInterval(tick);
        res.end();
      }
    }, 150);
  });
  try {
    // 900 ms in all, past the 300 ms limit, but never 300 ms without a byte.
    const r = await client(s.base, "t", () => 300).req(
      "GET",
      "/export/x/object?path=p",
    );
    assert.equal(await r.text(), "xxxxxx");
  } finally {
    await s.close();
  }
});
