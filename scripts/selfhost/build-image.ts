// An image the account's registry doesn't hold, built here with Docker from the checkout and
// pushed. githost's own CI pushes each commit's to githost's account (.github/workflows/images.yml);
// anyone else's deploy builds them, once for each change to what they're made from.
import { spawnSync } from "node:child_process";
import { dirtyInputs, root } from "./images.ts";

export interface ImageBuild {
  /** Relative to the repository root, which is the build's context. */
  dockerfile: string;
  /** `<registry>/<account>/<repository>:<tag>`. */
  name: string;
  registry: string;
  user: string;
  password: string;
}

/** Run `docker`, its output on the terminal. Null when it worked, or why it didn't. */
function docker(args: string[], input?: string): string | null {
  const r = spawnSync("docker", args, {
    cwd: root,
    stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"],
    ...(input === undefined ? {} : { input }),
  });
  if (r.error !== undefined) return r.error.message;
  return r.status === 0 ? null : `it exited ${String(r.status)}`;
}

/** Build and push one image. Null when it's in the registry, or what to tell the operator. */
export function buildAndPush(b: ImageBuild): string | null {
  const dirty = dirtyInputs(b.dockerfile);
  if (dirty.length > 0)
    return `these are changed and not committed, and the image is named by the commit:\n${dirty.join("\n")}\nCommit or stash them, then rerun.`;
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0)
    return "Docker isn't running (`docker info` failed). Start it, then rerun.";
  const built = docker([
    "build",
    "--platform",
    "linux/amd64",
    // One plain image manifest, no attestation index: what Cloudflare's registry takes.
    "--provenance=false",
    "-f",
    b.dockerfile,
    "-t",
    b.name,
    ".",
  ]);
  if (built !== null) return `docker build failed: ${built}.`;
  try {
    const login = docker(
      ["login", b.registry, "--username", b.user, "--password-stdin"],
      b.password,
    );
    if (login !== null) return `docker login failed: ${login}.`;
    const pushed = docker(["push", b.name]);
    return pushed === null ? null : `docker push failed: ${pushed}.`;
  } finally {
    // The credential lasts minutes and the image is large: neither stays. Docker's build cache
    // does, since it isn't only ours.
    spawnSync("docker", ["logout", b.registry], { stdio: "ignore" });
    spawnSync("docker", ["image", "rm", b.name], { stdio: "ignore" });
  }
}
