// A stand-in for the deployed gateway's POST /-/setup/migrate, for the dry run: it answers only to
// this run's SETUP_TOKEN, with 404 otherwise (as src/setup/migrate.ts does), and counts `pending`
// down one page a call, the shape of src/mirror-sync.ts's answer. GITHOST_SELFHOST_DRY_SYNC
// ("<pages>" or "<pages>,<accepted>") sets how many pages the sync takes (default 3) and, for tests,
// after how many calls the token stops being accepted, the way an expired one is. Node built-ins only.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export async function startSyncStandIn(
  token: string,
  spec = "",
): Promise<{ base: string; describe: string; close: () => Promise<void> }> {
  const [pages = 3, accepted = Infinity] = (spec !== "" ? spec : "3")
    .split(",")
    .map((x) => (x === "" ? undefined : Number(x)));
  let calls = 0;
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (
      req.method !== "POST" ||
      req.url !== "/-/setup/migrate" ||
      req.headers.authorization !== `Bearer ${token}` ||
      calls >= accepted
    )
      return send(404, { error: "not found" });
    calls++;
    const left = Math.max(0, pages - calls);
    send(200, { accounts: { pending: left * 200 }, pending: left * 200 });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    describe: `${pages} page${pages === 1 ? "" : "s"}${Number.isFinite(accepted) ? `, the token refused after ${accepted}` : ""}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
