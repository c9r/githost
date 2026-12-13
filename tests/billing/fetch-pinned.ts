// Stripe's tools for billing's tests and the owner's check, fetched from GitHub's release
// downloads once, verified against the SHA-256 pinned here, kept in a cache outside the checkout.
//
//   node tests/billing/fetch-pinned.ts stripe-mock|stripe    # prints the verified binary's path
//
// - stripe-mock (github.com/stripe/stripe-mock): Stripe's official API mock, for tests/billing.
// - stripe (github.com/stripe/stripe-cli): the Stripe CLI, whose `listen` forwards a real
//   test-mode account's webhooks to a local host (scripts/stripe-check.ts).
// Cache: $GITHOST_STRIPE_CACHE, else $XDG_CACHE_HOME/githost-stripe, else ~/.cache/githost-stripe.
// To move a pin: its version and the four SHA-256s from the release's checksums file(s).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** A pinned tool: its release, the sha256 of each platform's archive, and that archive's name. */
interface Pinned {
  version: string;
  repo: string;
  sha256: Record<string, string>;
  asset: (v: string, os: string, arch: string) => string;
}

export const TOOLS: Record<string, Pinned> = {
  "stripe-mock": {
    version: "0.207.0",
    repo: "stripe/stripe-mock",
    // stripe-mock_<version>_checksums.txt
    sha256: {
      darwin_arm64:
        "eded736a7d252bd95a168e5666377e383214ef35a1d83b350f4c10856849ae43",
      darwin_x64:
        "db6078febc3a9e24acc5f3ab45553d885fad0befad5baf6b96b1331b0c13819a",
      linux_arm64:
        "9c5e54e5ca62baa88e8206ac99432b9e98563d224b4a9d9615b0d998939b55c8",
      linux_x64:
        "8aaca2f264f28eec9b2fa1d79044617c776ce0e61f96ab2342bca603dede8a81",
    },
    asset: (v, os, arch) =>
      `stripe-mock_${v}_${os === "darwin" ? "darwin" : "linux"}_${arch === "x64" ? "amd64" : "arm64"}.tar.gz`,
  },
  stripe: {
    version: "1.56.2",
    repo: "stripe/stripe-cli",
    // stripe-mac-checksums.txt, stripe-linux-checksums.txt
    sha256: {
      darwin_arm64:
        "62c519d69146920a3156a64c77e3718cb3cd55e904a33a6fc6ea0eefbbadab3f",
      darwin_x64:
        "b879b8c6adb354142fc67e23e28cac3a4b66f4d83175e21487878356c8e84d17",
      linux_arm64:
        "42315de0df0edf9337761773bda62dce218c9eedf22b1071460e1f4451d763bb",
      linux_x64:
        "409a09cf66af0c68418deeff356c79048fd6da91384c918a9698e8a9f16f0095",
    },
    asset: (v, os, arch) =>
      `stripe_${v}_${os === "darwin" ? "mac-os" : "linux"}_${arch === "x64" ? "x86_64" : "arm64"}.tar.gz`,
  },
};

const sha256 = (file: string): string =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

export function cacheDir(): string {
  const given = process.env.GITHOST_STRIPE_CACHE ?? "";
  if (given !== "") return given;
  const xdg = process.env.XDG_CACHE_HOME ?? "";
  return join(xdg !== "" ? xdg : join(homedir(), ".cache"), "githost-stripe");
}

/** The path of the verified pinned tool, downloading it first if the cache lacks it. */
export function toolPath(name: string): string {
  const t = TOOLS[name];
  const plat = `${process.platform}_${process.arch}`;
  const want = t?.sha256[plat];
  if (t === undefined || want === undefined)
    throw new Error(`no pinned ${name} for ${plat}`);
  const asset = t.asset(t.version, process.platform, process.arch);
  const dir = join(cacheDir(), name, t.version);
  const archive = join(dir, asset);
  const bin = join(dir, plat, name);
  if (existsSync(bin) && existsSync(archive) && sha256(archive) === want)
    return bin;
  mkdirSync(dir, { recursive: true });
  const part = `${archive}.part-${process.pid}`;
  const url = `https://github.com/${t.repo}/releases/download/v${t.version}/${asset}`;
  process.stderr.write(`fetch-pinned: downloading ${url}\n`);
  try {
    execFileSync(
      "curl",
      [
        "-fsSL",
        "--retry",
        "2",
        "--connect-timeout",
        "20",
        "-m",
        "300",
        "-o",
        part,
        url,
      ],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
  } catch {
    rmSync(part, { force: true });
    throw new Error(`fetch-pinned: couldn't download ${url}`);
  }
  const got = sha256(part);
  if (got !== want) {
    rmSync(part, { force: true });
    throw new Error(`fetch-pinned: ${asset} has sha256 ${got}, pinned ${want}`);
  }
  // Unpack beside, then move into place: a concurrent run sees nothing or a whole binary.
  const tmp = join(dir, `unpack-${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp);
  execFileSync("tar", ["-xzf", part, "-C", tmp]);
  rmSync(join(dir, plat), { recursive: true, force: true });
  renameSync(tmp, join(dir, plat));
  renameSync(part, archive);
  if (!existsSync(bin))
    throw new Error(`fetch-pinned: ${asset} has no ${name} at its top level`);
  return bin;
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    console.log(toolPath(process.argv[2] ?? "stripe-mock"));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
