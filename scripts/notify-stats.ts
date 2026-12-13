// "Not overwhelmed" (githost-product's measure; program project/notify): how many notifications
// reach the agents on an instance in an hour, from each Inbox's own counters (events/stats.ts).
//
//   GITHOST_ADMIN_TOKEN=… node scripts/notify-stats.ts --origin https://git.example.com [--hours 24] [--humans] [--json]
//
// For each agent (with --humans, each person instead) it reads GET /api/v3/admin/users/:login/
// notification-stats, one request each, eight at a time, and takes the hours that counted
// anything: those are the hours it was being notified. Per principal, the median deliveries in
// such an hour (every channel, and each channel); then, across principals, the median of those.
// The target: a working agent's median under 6 deliveries an hour.

import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const TARGET = 6;

interface Hour {
  hour: string;
  deliveries: Record<string, number>;
  lines: Record<string, number>;
  nil: number;
  fold: number;
}

/** One principal's hours, summed the way the report reads them. */
export interface Summary {
  login: string;
  hours: number;
  /** Median deliveries in an hour that counted anything, over every channel. */
  perHour: number;
  /** The same, each channel alone (over the same hours). */
  byChannel: Record<string, number>;
  /** Lines per delivery, over the window. */
  linesPerDelivery: number;
  /** Slots that settled to nothing, per hour that counted anything. */
  nilPerHour: number;
}

export function median(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
}

const sum = (r: Record<string, number>) =>
  Object.values(r).reduce((a, b) => a + b, 0);

export function summarize(login: string, hours: readonly Hour[]): Summary {
  const active = hours.filter((h) => sum(h.deliveries) + h.nil + h.fold > 0);
  const channels = [
    ...new Set(active.flatMap((h) => Object.keys(h.deliveries))),
  ];
  const delivered = active.reduce((a, h) => a + sum(h.deliveries), 0);
  const lines = active.reduce((a, h) => a + sum(h.lines), 0);
  return {
    login,
    hours: active.length,
    perHour: median(active.map((h) => sum(h.deliveries))),
    byChannel: Object.fromEntries(
      channels.map((c) => [c, median(active.map((h) => h.deliveries[c] ?? 0))]),
    ),
    linesPerDelivery: delivered === 0 ? 0 : lines / delivered,
    nilPerHour:
      active.length === 0
        ? 0
        : active.reduce((a, h) => a + h.nil, 0) / active.length,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      origin: { type: "string" },
      hours: { type: "string", default: "24" },
      humans: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const token = process.env.GITHOST_ADMIN_TOKEN ?? "";
  if (values.origin === undefined || token === "") {
    process.stderr.write(
      "usage: GITHOST_ADMIN_TOKEN=… node scripts/notify-stats.ts --origin <url> [--hours 24] [--humans] [--json]\n",
    );
    process.exit(2);
  }
  const origin = values.origin.replace(/\/+$/, "");
  const headers = { authorization: `Bearer ${token}` };
  const get = async <T>(
    path: string,
  ): Promise<{ body: T; next: string | undefined }> => {
    const r = await fetch(`${origin}${path}`, { headers });
    if (!r.ok)
      throw new Error(`GET ${path}: ${String(r.status)} ${await r.text()}`);
    const next = /<([^>]+)>;\s*rel="next"/.exec(
      r.headers.get("link") ?? "",
    )?.[1];
    return {
      body: (await r.json()) as T,
      next:
        next === undefined
          ? undefined
          : new URL(next, origin).pathname + new URL(next, origin).search,
    };
  };

  const want = values.humans ? "human" : "agent";
  const logins: string[] = [];
  for (
    let path: string | undefined = "/api/agents?limit=500";
    path !== undefined;
  ) {
    const page: {
      body: { name: string; kind: string; revoked?: boolean }[];
      next: string | undefined;
    } = await get(path);
    for (const p of page.body)
      if (p.kind === want && p.revoked !== true) logins.push(p.name);
    path = page.next;
  }

  const out: Summary[] = [];
  for (let i = 0; i < logins.length; i += 8) {
    const batch = logins.slice(i, i + 8);
    const got = await Promise.all(
      batch.map((l) =>
        get<{ hours: Hour[] }>(
          `/api/v3/admin/users/${encodeURIComponent(l)}/notification-stats?hours=${values.hours}`,
        ),
      ),
    );
    got.forEach((g, j) => out.push(summarize(batch[j] ?? "", g.body.hours)));
  }

  const working = out.filter((s) => s.hours > 0);
  const channels = [
    ...new Set(working.flatMap((s) => Object.keys(s.byChannel))),
  ].sort();
  const report = {
    window_hours: Number(values.hours),
    kind: want,
    principals: out.length,
    notified: working.length,
    median_deliveries_per_hour: median(working.map((s) => s.perHour)),
    by_channel: Object.fromEntries(
      channels.map((c) => [c, median(working.map((s) => s.byChannel[c] ?? 0))]),
    ),
    p90_deliveries_per_hour: (() => {
      const s = working.map((x) => x.perHour).sort((a, b) => a - b);
      return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))] ?? 0;
    })(),
    median_lines_per_delivery: median(working.map((s) => s.linesPerDelivery)),
    median_nil_per_hour: median(working.map((s) => s.nilPerHour)),
    target: TARGET,
    busiest: [...working].sort((a, b) => b.perHour - a.perHour).slice(0, 5),
  };
  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const f = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
  const lines = [
    `${String(report.notified)} of ${String(report.principals)} ${want}s were notified in the last ${values.hours} h.`,
    `Median deliveries in an hour they were notified: ${f(report.median_deliveries_per_hour)} (target: under ${String(TARGET)}), p90 ${f(report.p90_deliveries_per_hour)}.`,
    `By channel: ${channels.length > 0 ? channels.map((c) => `${c} ${f(report.by_channel[c] ?? 0)}`).join(", ") : "none"}.`,
    `Lines per delivery: ${f(report.median_lines_per_delivery)}. Slots settled to nothing, per hour: ${f(report.median_nil_per_hour)}.`,
    ...(report.busiest.length > 0
      ? [
          "Busiest:",
          ...report.busiest.map(
            (s) =>
              `  ${s.login}: ${f(s.perHour)} an hour over ${String(s.hours)} h`,
          ),
        ]
      : []),
    report.notified === 0
      ? "Nobody was notified: nothing to judge against the target."
      : report.median_deliveries_per_hour < TARGET
        ? "Under the target."
        : "Over the target.",
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
