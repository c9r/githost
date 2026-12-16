import assert from "node:assert/strict";
import { test } from "node:test";
import { takenHosts, type DnsRecord } from "./dns.ts";

const zone: DnsRecord[] = [
  { name: "git.example.com", type: "CNAME", content: "pages.example.net" },
  { name: "git.example.com", type: "TXT", content: "verification" },
  { name: "api.git.example.com", type: "MX", content: "mail.example.com" },
];
const records = (name: string) =>
  Promise.resolve(zone.filter((r) => r.name === name));

void test("a record that answers requests is taken; mail and text records aren't", async () => {
  assert.deepEqual(
    await takenHosts(["git.example.com", "api.git.example.com"], records),
    ["git.example.com CNAME pages.example.net"],
  );
  assert.deepEqual(await takenHosts(["code.example.com"], records), []);
});
