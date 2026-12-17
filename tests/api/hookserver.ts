// A loopback webhook receiver for the releases and forks checks: records every delivery and
// answers 200. `next(pred, what)` waits (≤15 s) for a delivery matching `pred` and returns it
// parsed: {event, delivery, signature, payload, body}.
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** One recorded delivery. */
export interface Delivery {
  event: string | string[] | undefined;
  delivery: string | string[] | undefined;
  signature: string | string[] | undefined;
  payload: { action?: string } | null;
  body: string;
}

export async function receiver(secret: string) {
  const got: Delivery[] = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c));
    req.on("end", () => {
      let payload: Delivery["payload"] = null;
      try {
        payload = JSON.parse(body) as Delivery["payload"];
      } catch {
        // not JSON: kept as body only
      }
      got.push({
        event: req.headers["x-github-event"],
        delivery: req.headers["x-github-delivery"],
        signature: req.headers["x-hub-signature-256"],
        payload,
        body,
      });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return {
    // A public-looking name serve routes here under the test run (scripts/serve-system.ts testReceivers).
    url: `http://r${(srv.address() as AddressInfo).port}.receiver.test/hook`,
    got,
    sign: (body: string) =>
      "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
    async next(pred: (d: Delivery) => boolean, what: string) {
      const t = Date.now();
      for (;;) {
        const d = got.find(pred);
        if (d !== undefined) return d;
        if (Date.now() - t > 15_000)
          throw new Error(
            `${what}: no delivery after 15 s (got ${got.map((g) => `${String(g.event)}/${g.payload?.action ?? ""}`).join(", ")})`,
          );
        await new Promise<void>((r) => setTimeout(r, 50));
      }
    },
    close: () => new Promise<void>((r) => srv.close(() => r())),
  };
}
