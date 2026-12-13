#!/usr/bin/env node
// The pinned GitHub CLI for tests/gh: fetch it from GitHub's release downloads once, verify it
// against the SHA-256 pinned here, and keep it in a cache outside the checkout.
//
//   node tests/gh/fetch-gh.ts            # prints the path of the verified `gh` binary
//
// Cache: $GITHOST_GH_CACHE, else $XDG_CACHE_HOME/githost-gh, else ~/.cache/githost-gh; the binary
// is <cache>/<version>/<asset>/bin/gh. A cached binary is used only if the archive it came from
// (kept beside it) still matches the pin. Downloads go through curl, which honours the proxy
// environment. Only this script needs the network, and only on the first run on a machine;
// `pnpm acceptance:serve` never does.
//
// To move the pin: set VERSION and the four SHA256 values from the release's
// gh_<version>_checksums.txt, and update docs/API.md ("gh").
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

export const VERSION = "2.107.0";
export const SHA256 = {
  "macOS_arm64.zip":
    "91e143fc21df77ec3130b7e68711f71075dd6aae330296f25fc8819a2f574fbe",
  "macOS_amd64.zip":
    "fdaeb8bc75e2af94ef5beb57723c9d7521e546070479dffa370f98de95f006be",
  "linux_arm64.tar.gz":
    "2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f",
  "linux_amd64.tar.gz":
    "3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270",
};

function asset() {
  const os = ({ darwin: "macOS", linux: "linux" } as Record<string, string>)[
    process.platform
  ];
  const arch = ({ arm64: "arm64", x64: "amd64" } as Record<string, string>)[
    process.arch
  ];
  if (os === undefined || arch === undefined)
    throw new Error(`no pinned gh for ${process.platform}/${process.arch}`);
  return `${os}_${arch}.${os === "macOS" ? "zip" : "tar.gz"}`;
}

const sha256 = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

export function cacheDir() {
  const given = process.env.GITHOST_GH_CACHE ?? "";
  if (given !== "") return given;
  const xdg = process.env.XDG_CACHE_HOME ?? "";
  const base = xdg !== "" ? xdg : join(homedir(), ".cache");
  return join(base, "githost-gh");
}

/** The path of the verified pinned `gh`, downloading it first if the cache lacks it. */
export function ghPath() {
  const a = asset();
  const want = (SHA256 as Record<string, string>)[a];
  const name = `gh_${VERSION}_${a}`;
  const stem = name.replace(/\.(zip|tar\.gz)$/, "");
  const dir = join(cacheDir(), VERSION);
  const archive = join(dir, name);
  const bin = join(dir, stem, "bin", "gh");
  if (existsSync(bin) && existsSync(archive) && sha256(archive) === want)
    return bin;
  mkdirSync(dir, { recursive: true });
  const part = `${archive}.part-${process.pid}`;
  const url = `https://github.com/cli/cli/releases/download/v${VERSION}/${name}`;
  process.stderr.write(`fetch-gh: downloading ${url}\n`);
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
    throw new Error(`fetch-gh: couldn't download ${url}`);
  }
  const got = sha256(part);
  if (got !== want) {
    rmSync(part, { force: true });
    throw new Error(`fetch-gh: ${name} has sha256 ${got}, pinned ${want}`);
  }
  // Unpack into a fresh directory, then move it into place: a concurrent run sees either nothing
  // or a whole binary.
  const tmp = join(dir, `unpack-${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp);
  if (a.endsWith(".zip")) execFileSync("unzip", ["-q", part, "-d", tmp]);
  else execFileSync("tar", ["-xzf", part, "-C", tmp]);
  rmSync(join(dir, stem), { recursive: true, force: true });
  renameSync(join(tmp, stem), join(dir, stem));
  rmSync(tmp, { recursive: true, force: true });
  renameSync(part, archive);
  const v = execFileSync(bin, ["--version"], { encoding: "utf8" });
  if (!v.includes(`gh version ${VERSION} `))
    throw new Error(`fetch-gh: ${bin} says ${v.trim()}`);
  return bin;
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    console.log(ghPath());
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
