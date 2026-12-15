// What `pnpm selfhost` checks once it knows the account, before it builds or creates anything, so
// that what would otherwise stop a run partway (after the build, the resources and the image copy),
// or deploy something it shouldn't, is said up front, all at once. Each check reads; none changes
// anything. Each finding is "ok" (said as a plain line), "warn" (⚠, the run goes on) or "refuse"
// (the run stops before step 3, naming what to do).
//
// - The checkout: a real deploy from uncommitted changes to tracked files is refused, since the
//   Workers would run code no commit holds while the version record (selfhost/deployed.json) names
//   HEAD. Ignored files (githost.*.jsonc, builds) don't count, and a dry run only warns. A checkout
//   that isn't on a release tag is warned about: only releases passed the acceptance battery.
// - R2: until R2 is enabled on the account no bucket can be made, and every R2 call fails with
//   Cloudflare's code 10042 ("not entitled"). Refused, saying where in the dashboard to enable it.
// - The hostname, on a first deploy only (after one, its record is the instance's own): a DNS record
//   already on it is refused. `cf deploy` would replace it without asking (its custom-domain publish
//   overrides a conflicting record when its output isn't a terminal, as here: cf 1.1.0's deploy sets
//   override_existing_dns_record then). A hostname answering
//   only through a wildcard has no record of its own, so it passes. A zone whose nameservers aren't
//   Cloudflare's is warned about: a custom domain needs the zone Active on Cloudflare, which a
//   partial (CNAME) setup may still be.
//
// DNS goes through `Lookup`, so the dry run answers from its pretend account (scripts/selfhost/
// dry-api.ts, dryLookup) and never touches the network; dnsLookup is the real one. Node built-ins only.
import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import type { Git } from "./stops.ts";
import { errorCodes, said, type CfResult } from "./cf.ts";

/** One thing the preflight found. */
export interface Finding {
  level: "ok" | "warn" | "refuse";
  message: string;
}

/** DNS, as far as the preflight asks it. Both throw when the lookup itself fails (a timeout, say). */
export interface Lookup {
  /** What `name` answers with ("A 192.0.2.1", "CNAME edge.example.net"); [] when nothing. */
  records(name: string): Promise<string[]>;
  /** `name`'s nameservers when it is a zone's apex; undefined when it isn't one. */
  nameservers(name: string): Promise<string[] | undefined>;
}

/** The checkout: refused with uncommitted changes to tracked files (a dry run warns); warned off a release tag. */
export function checkCheckout(
  git: Git,
  { dryRun }: { dryRun: boolean },
): Finding[] {
  const out: Finding[] = [];
  const status = git("status", "--porcelain", "--untracked-files=no");
  const tag = git(
    "describe",
    "--tags",
    "--exact-match",
    "--match",
    "v[0-9]*",
    "HEAD",
  );
  const head = git("rev-parse", "--short=12", "HEAD") ?? "HEAD";
  if (status === null)
    out.push({
      level: "warn",
      message: "couldn't ask git for uncommitted changes (`git status` failed)",
    });
  else if (status !== "") {
    // "XY path"; the output is trimmed, so the first line may have lost X's space.
    const paths = status
      .split("\n")
      .map((l) => l.replace(/^[ A-Z?!]{1,2} /, ""));
    const shown = `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? `, and ${paths.length - 5} more` : ""}`;
    out.push(
      dryRun
        ? {
            level: "warn",
            message: `uncommitted changes to tracked files (${shown}): a real deploy refuses them until they're committed or stashed.`,
          }
        : {
            level: "refuse",
            message: [
              `uncommitted changes to tracked files: ${shown}.`,
              `A deploy builds what's in the working tree, but its version record names only commit ${head}, so the`,
              "instance would run code no commit holds, and upgrades and rollbacks would reason from the wrong code.",
              "Commit them (a branch of your own is fine) or `git stash` them, then rerun. Files git ignores, such as",
              "githost.*.jsonc, don't count.",
            ].join("\n"),
          },
    );
  }
  if (tag !== null) out.push({ level: "ok", message: `release ${tag}` });
  else {
    const latest =
      (git("tag", "--list", "v[0-9]*", "--sort=-v:refname") ?? "").split(
        "\n",
      )[0] ?? "";
    out.push({
      level: "warn",
      message: `${head} isn't a release: only releases passed githost's acceptance battery${latest !== "" ? `. The newest is ${latest} (\`git checkout ${latest}\`)` : ""}. See docs/selfhost/index.md, "Install".`,
    });
  }
  return out;
}

/** Cloudflare's answer to an R2 call on an account without R2: code 10042, NotEntitled (r2/api/error-codes). */
export function isR2NotEnabled(r: CfResult): boolean {
  return (
    r.code !== 0 &&
    (errorCodes(r).includes(10042) ||
      /enable R2|not entitled/i.test(r.stderr + r.stdout))
  );
}

/** R2, from `cf r2 buckets list`: refused when it isn't enabled on the account. */
export function checkR2(r: CfResult, account: string): Finding {
  if (r.code === 0) return { level: "ok", message: "R2 enabled" };
  if (isR2NotEnabled(r))
    return {
      level: "refuse",
      message: [
        `R2 isn't enabled on account ${account}, so no bucket can be made, and the instance keeps its packs in one.`,
        "Enable it in the Cloudflare dashboard: Storage & databases › R2 › Overview, and complete the checkout",
        "that adds an R2 subscription (R2 has a free tier; usage beyond it is billed). Then rerun.",
      ].join("\n"),
    };
  return {
    level: "warn",
    message: `couldn't list R2 buckets, so whether R2 is enabled is unknown: ${said(r).trim().split("\n")[0] ?? ""}`,
  };
}

const CLOUDFLARE_NS = /\.ns\.cloudflare\.com\.?$/i;

/**
 * The hostname, on a first deploy (`first`: no instance yet): refused when it already has a DNS
 * record of its own; warned when its zone's nameservers aren't Cloudflare's or can't be found.
 * After a first deploy the record is the instance's, so nothing is checked.
 */
export async function checkHostname(
  host: string,
  lookup: Lookup,
  { first }: { first: boolean },
): Promise<Finding[]> {
  if (!first) return [];
  const out: Finding[] = [];
  const labels = host.split(".");
  const parent = labels.slice(1).join(".");
  const failed = (e: unknown) =>
    (e as { code?: string }).code ?? (e as Error).message;
  try {
    const records = await lookup.records(host);
    // A wildcard answers any name under it, so a made-up sibling answering the same means the
    // hostname has no record of its own, and the custom domain's goes beside the wildcard.
    let wildcard = false;
    if (records.length > 0) {
      const probe = `githost-${randomBytes(6).toString("hex")}.${parent}`;
      const sibling = await lookup.records(probe).catch(() => []);
      wildcard =
        sibling.length > 0 &&
        [...sibling].sort().join() === [...records].sort().join();
    }
    if (records.length > 0 && !wildcard)
      out.push({
        level: "refuse",
        message: [
          `${host} already has a DNS record (${records.slice(0, 3).join("; ")}). The gateway's custom domain makes its own`,
          "record and certificate, and `cf deploy` replaces a record in its way without asking. If it's yours to replace,",
          `delete it (Cloudflare dashboard › ${parent} › DNS › Records) and rerun once lookups stop answering (up to`,
          "the record's TTL). Otherwise choose another hostname with --host.",
        ].join("\n"),
      });
    else
      out.push({
        level: "ok",
        message: `${host} has no DNS record of its own yet${wildcard ? " (a wildcard answers for it)" : ""}`,
      });
  } catch (e) {
    out.push({
      level: "warn",
      message: `couldn't look up ${host} (${failed(e)}): if it already has a DNS record, the deploy replaces it.`,
    });
  }
  // The zone: the nearest name above the hostname, or the hostname itself, with nameservers.
  try {
    let zone: { name: string; ns: string[] } | undefined;
    for (let i = 0; i < labels.length - 1 && zone === undefined; i++) {
      const name = labels.slice(i).join(".");
      const ns = await lookup.nameservers(name);
      if (ns !== undefined) zone = { name, ns };
    }
    if (zone === undefined)
      out.push({
        level: "warn",
        message: `found no DNS zone for ${host}: its domain must be registered, and a zone on your Cloudflare account, Active.`,
      });
    else if (
      zone.ns.length === 0 ||
      !zone.ns.every((n) => CLOUDFLARE_NS.test(n))
    )
      out.push({
        level: "warn",
        message: [
          `${zone.name}'s nameservers (${zone.ns.join(", ")}) aren't Cloudflare's. A Workers custom domain needs the zone on`,
          `your account and Active. If ${zone.name} is a partial (CNAME) setup, that may be fine; otherwise set the two`,
          `nameservers the dashboard shows (${zone.name} › Overview) at your registrar, and wait for the zone to turn Active.`,
        ].join("\n"),
      });
    else
      out.push({
        level: "ok",
        message: `${zone.name} is on Cloudflare's nameservers`,
      });
  } catch (e) {
    out.push({
      level: "warn",
      message: `couldn't look up the nameservers of ${host}'s zone (${failed(e)}): it must be on your Cloudflare account, Active.`,
    });
  }
  return out;
}

/** Codes that mean "no such record" rather than "the lookup failed". */
const NO_ANSWER = new Set(["ENODATA", "ENOTFOUND"]);

/** DNS through the system's resolvers. */
export function dnsLookup(): Lookup {
  const dns = new Resolver({ timeout: 4000, tries: 2 });
  const none = <T>(p: Promise<T[]>): Promise<T[]> =>
    p.catch((e: unknown) => {
      if (NO_ANSWER.has((e as { code?: string }).code ?? "")) return [];
      throw e;
    });
  return {
    async records(name) {
      const [a, aaaa, cname] = await Promise.all([
        none(dns.resolve4(name)),
        none(dns.resolve6(name)),
        none(dns.resolveCname(name)),
      ]);
      return [
        ...cname.map((x) => `CNAME ${x}`),
        ...a.map((x) => `A ${x}`),
        ...aaaa.map((x) => `AAAA ${x}`),
      ];
    },
    async nameservers(name) {
      const ns = await none(dns.resolveNs(name));
      return ns.length > 0 ? ns : undefined;
    },
  };
}

/** The findings as lines to print: ok plain, warnings with ⚠. Refusals are the caller's to stop on. */
export function findingLines(findings: Finding[]): string[] {
  return findings
    .filter((f) => f.level !== "refuse")
    .map((f) =>
      (f.level === "warn" ? `⚠ ${f.message}` : f.message).replaceAll(
        "\n",
        "\n    ",
      ),
    );
}
