// `pnpm selfhost --remove`: take an instance down whole. It removes the Workers (their custom domains
// and DNS records go with them), container applications, queues, D1 databases, KV namespaces, R2
// buckets (emptied first) and the R2 API token: everything the deploy makes, named by its prefix.
// Without `--confirm <prefix>` it only lists them. All the instance's data goes with it, and nothing
// brings it back except a backup, so the confirmation names the prefix again.
//
// Two instances can share an account, and one prefix can begin another's (`gh` and `gh-test`).
// So a name under `<prefix>-` is this instance's when it is this release's (instanceNames), or when
// it is no other prefix's name for the same thing: a name that only an older release made goes too
// (a queue since folded into another, say). A name that is a longer prefix's own (`gh-test-web`,
// `gh-test-packs`) is listed and left in place.
//
// The container images stay: they're the account's, shared by every instance in it.
import { RESOURCES } from "../../config/all-resources.ts";
import { WORKERS } from "../../config/workers.ts";
import { said, type CfResult } from "./cf.ts";

/** Everything a deploy of this release makes for `prefix`, by kind. */
export interface Names {
  Worker: string[];
  "container application": string[];
  queue: string[];
  database: string[];
  "KV namespace": string[];
  bucket: string[];
  "API token": string[];
}
export type Kind = keyof Names;

/**
 * Is `name`, under `prefix-`, another instance's: this release's name for the same kind of thing
 * under a longer prefix (`walk-test-web` for `walk`)? Not when it's `prefix`'s own.
 */
export function anothers(prefix: string, kind: Kind, name: string): boolean {
  if (
    !name.startsWith(`${prefix}-`) ||
    instanceNames(prefix)[kind].includes(name)
  )
    return false;
  const rest = name.slice(prefix.length + 1).split("-");
  for (let i = 1; i < rest.length; i++) {
    const longer = `${prefix}-${rest.slice(0, i).join("-")}`;
    if (instanceNames(longer)[kind].includes(name)) return true;
  }
  return false;
}

/**
 * The account's buckets (R2Resource.account: the backups'), which outlive every instance: removing one
 * never touches them, even when an instance's prefix would match (`githost-backups` under `githost`).
 */
const ACCOUNT_BUCKETS: ReadonlySet<string> = new Set(
  WORKERS.flatMap((w) =>
    RESOURCES[w.role]("production")
      .r2.filter((b) => b.account === true)
      .map((b) => b.name),
  ),
);

/** The names a deploy with `prefix` gives what it makes (selfhost-system.ts's `rn`, workerName). */
export function instanceNames(prefix: string): Names {
  const rn = (n: string) =>
    n.startsWith("githost-") ? `${prefix}-${n.slice(8)}` : n;
  const all = WORKERS.map((w) => RESOURCES[w.role]("production"));
  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  // The account's buckets (the backups') aren't the instance's: never among what it removes.
  const buckets = uniq(
    all.flatMap((r) =>
      r.r2.filter((b) => b.account !== true).map((b) => rn(b.name)),
    ),
  );
  return {
    Worker: WORKERS.map((w) => `${prefix}-${w.role}`).sort(),
    "container application": uniq(
      all.flatMap((r) => r.containers.map((c) => rn(c.name))),
    ),
    queue: uniq(
      all.flatMap((r) => [
        ...r.queues.producers.map((q) => rn(q.queue)),
        ...r.queues.consumers.flatMap((q) => [
          rn(q.queue),
          ...(q.deadLetterQueue !== undefined ? [rn(q.deadLetterQueue)] : []),
        ]),
      ]),
    ),
    database: uniq(all.flatMap((r) => r.d1.map((d) => rn(d.name)))),
    "KV namespace": uniq(all.flatMap((r) => r.kv.map((k) => rn(k.name)))),
    bucket: buckets,
    // selfhost-system.ts: the packs bucket's S3 token, `<packs bucket>-s3`.
    "API token": [`${rn("githost-packs")}-s3`],
  };
}

interface Listing {
  list: string[];
  paged: boolean;
  name: string;
  id: string;
  del: string[];
  /** A token that may list everything else may not list this: left unread, and said so. */
  optional?: true;
}
const LISTINGS = (prefix: string): Record<Kind, Listing> => ({
  Worker: {
    list: ["workers", "list"],
    paged: true,
    name: "name",
    id: "name",
    del: [
      "workers",
      "delete",
      "--delete-with-references",
      "--delete-containers",
      "--force",
    ],
  },
  "container application": {
    list: ["containers", "applications", "list"],
    paged: false,
    name: "name",
    id: "id",
    del: ["containers", "applications", "delete", "--force"],
  },
  queue: {
    list: ["queues", "list"],
    paged: true,
    name: "queue_name",
    id: "queue_id",
    del: ["queues", "delete", "--force"],
  },
  database: {
    list: ["d1", "list"],
    paged: true,
    name: "name",
    id: "uuid",
    del: ["d1", "delete", "--force"],
  },
  "KV namespace": {
    list: ["kv", "namespaces", "list"],
    paged: true,
    name: "title",
    id: "id",
    del: ["kv", "namespaces", "delete", "--force"],
  },
  bucket: {
    list: ["r2", "buckets", "list", "--name-contains", `${prefix}-`],
    paged: false,
    name: "name",
    id: "name",
    del: ["r2", "buckets", "delete", "--force"],
  },
  "API token": {
    list: ["accounts", "tokens", "list"],
    paged: false,
    name: "name",
    id: "id",
    del: ["accounts", "tokens", "delete", "--force"],
    optional: true,
  },
});
/** Deleted in this order: a Worker first, since a queue it consumes or a class it binds holds the rest. */
const ORDER: Kind[] = [
  "Worker",
  "container application",
  "queue",
  "database",
  "KV namespace",
  "bucket",
  "API token",
];

type Row = Record<string, unknown>;
type Run = (args: string[]) => Promise<CfResult>;

/** `cf`'s JSON, past any line it prints first (a page's `result_info:`). */
function parse(r: CfResult, what: string): unknown {
  const at = r.stdout.search(/^[[{]/m);
  try {
    return JSON.parse(at < 0 ? r.stdout : r.stdout.slice(at));
  } catch {
    throw new Error(
      `${what}: \`cf\` printed something that isn't JSON:\n${r.stdout.slice(0, 300)}`,
    );
  }
}

async function listAll(
  run: Run,
  l: Listing,
): Promise<{ name: string; id: string }[]> {
  const rows: Row[] = [];
  for (let page = 1; ; page++) {
    const args = [
      ...l.list,
      ...(l.paged ? ["--page", String(page), "--per-page", "100"] : []),
    ];
    const r = await run(args);
    if (r.code !== 0)
      throw new Error(`cf ${l.list.join(" ")}: ${said(r).trim()}`);
    const got = parse(r, `cf ${l.list.join(" ")}`) as
      | Row[]
      | { buckets: Row[] };
    const batch = Array.isArray(got) ? got : got.buckets;
    rows.push(...batch);
    if (!l.paged || batch.length < 100) break;
  }
  return rows.map((r) => ({ name: String(r[l.name]), id: String(r[l.id]) }));
}

export interface RemovePorts {
  run: Run;
  say: (line: string) => void;
}

export interface Removal {
  /** This release's names still there afterwards (all of them, when only listing). */
  left: string[];
  /** Names starting with `<prefix>-` that aren't this release's: listed, left in place. */
  others: string[];
  /** Kinds the token couldn't list (an optional listing refused), each with why: neither read nor removed. */
  unread: string[];
}

/** List what an instance has, and with `remove`, delete it. */
export async function removeInstance(
  prefix: string,
  remove: boolean,
  { run, say }: RemovePorts,
): Promise<Removal> {
  const names = instanceNames(prefix);
  const listings = LISTINGS(prefix);
  const find = async (k: Kind) => {
    const rows = await listAll(run, listings[k]);
    return {
      ours: rows.filter(
        (r) =>
          !(k === "bucket" && ACCOUNT_BUCKETS.has(r.name)) &&
          (names[k].includes(r.name) ||
            (r.name.startsWith(`${prefix}-`) && !anothers(prefix, k, r.name))),
      ),
      others: rows.filter((r) => anothers(prefix, k, r.name)),
    };
  };

  if (remove) {
    // Cloudflare won't delete a Worker that consumes a queue, so the consumers go first.
    for (const q of (await find("queue")).ours) {
      const r = await run(["queues", "consumers", "list", "--queue-id", q.id]);
      if (r.code !== 0)
        throw new Error(`${q.name}'s consumers: ${said(r).trim()}`);
      for (const c of parse(r, `${q.name}'s consumers`) as Row[]) {
        const d = await run([
          "queues",
          "consumers",
          "delete",
          "--queue-id",
          q.id,
          String(c["consumer_id"]),
          "--force",
        ]);
        if (d.code !== 0)
          say(`  refused ${q.name}'s consumer: ${firstLine(d)}`);
      }
    }
    // R2 refuses to delete a bucket that holds anything: empty each, a thousand keys at a time.
    for (const b of (await find("bucket")).ours) {
      let gone = 0;
      for (;;) {
        const r = await run([
          "r2",
          "objects",
          "list",
          "--bucket-name",
          b.name,
          "--per-page",
          "1000",
        ]);
        if (r.code !== 0)
          throw new Error(`${b.name}'s objects: ${said(r).trim()}`);
        const keys = (parse(r, `${b.name}'s objects`) as Row[]).map((o) =>
          String(o["key"]),
        );
        if (keys.length === 0) break;
        const d = await run([
          "r2",
          "objects",
          "bulk-delete",
          "--bucket-name",
          b.name,
          "--body",
          JSON.stringify(keys),
          "--force",
        ]);
        if (d.code !== 0)
          throw new Error(`emptying ${b.name}: ${said(d).trim()}`);
        gone += keys.length;
      }
      say(`  emptied bucket ${b.name}${gone > 0 ? `: ${gone} objects` : ""}`);
    }
  }

  const left: string[] = [];
  const others: string[] = [];
  const unread: string[] = [];
  for (const k of ORDER) {
    let found: Awaited<ReturnType<typeof find>>;
    try {
      found = await find(k);
    } catch (e) {
      if (listings[k].optional !== true) throw e;
      unread.push(
        `${k}s (${/\b403\b/.test((e as Error).message) ? "the token may not list them" : ((e as Error).message.split("\n")[0] ?? "")})`,
      );
      continue;
    }
    // A Worker another still binds is refused at first, so what's left is tried again.
    for (let round = 0; remove && round < 3 && found.ours.length > 0; round++) {
      for (const x of found.ours) {
        const r = await run([...listings[k].del, x.id]);
        say(
          `  ${r.code === 0 ? "deleted" : "refused"} ${k} ${x.name}${r.code === 0 ? "" : `: ${firstLine(r)}`}`,
        );
      }
      found = await find(k);
    }
    left.push(...found.ours.map((x) => x.name));
    others.push(...found.others.map((x) => `${k} ${x.name}`));
    if (!remove)
      say(
        `  ${k}: ${
          found.ours.length === 0
            ? "none"
            : found.ours
                .map((x) => x.name)
                .sort()
                .join(", ")
        }`,
      );
  }
  return { left, others, unread };
}

const firstLine = (r: CfResult): string =>
  said(r)
    .trim()
    .split("\n")
    .find((l) => /\w/.test(l) && !/^[┌└]/.test(l.trim())) ?? "";
