// An image the account's registry doesn't hold, built here with Docker from the checkout and
// pushed. githost's own CI pushes each commit's to githost's account (.github/workflows/images.yml);
// anyone else's deploy builds them, once for each change to what they're made from.
import { spawnSync } from "node:child_process";
import { dirtyInputs, root } from "./images.ts";

export interface ImageBuild {
  /** Relative to the repository root, which is the build's context. */
  dockerfile: string;
  /** The stage to build; absent, the last. */
  target?: string | undefined;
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

/** `docker <args>`'s exit status, quietly; null when it couldn't run at all. */
export type DockerStatus = (args: string[]) => number | null;
const dockerStatus: DockerStatus = (args) =>
  spawnSync("docker", args, { stdio: "ignore" }).status;

/**
 * Why this machine can't build an image, or null. A plan asks too, so an operator without Docker
 * learns it before a deploy has created anything, not partway through one.
 */
export function dockerProblem(
  status: DockerStatus = dockerStatus,
): string | null {
  if (status(["info"]) !== 0)
    return "Docker isn't running, or isn't installed (`docker info` failed). Install or start it, then rerun.";
  // `--platform` and `--provenance` are buildx's; the legacy builder refuses them.
  if (status(["buildx", "version"]) !== 0)
    return "Docker has no buildx (`docker buildx version` failed). Install the buildx plugin, then rerun.";
  return null;
}

/** Why `dockerfile`'s image can't be built and pushed from here now, or null. */
export function buildProblem(
  dockerfile: string,
  status: DockerStatus = dockerStatus,
): string | null {
  const dirty = dirtyInputs(dockerfile);
  if (dirty.length > 0)
    return `these are changed and not committed, and the image is named by the commit:\n${dirty.join("\n")}\nCommit or stash them, then rerun.`;
  return dockerProblem(status);
}

/** Build and push one image. Null when it's in the registry, or what to tell the operator. */
export function buildAndPush(b: ImageBuild): string | null {
  const problem = buildProblem(b.dockerfile);
  if (problem !== null) return problem;
  const built = docker([
    "build",
    "--platform",
    "linux/amd64",
    // One plain image manifest, no attestation index: what Cloudflare's registry takes.
    "--provenance=false",
    "-f",
    b.dockerfile,
    ...(b.target === undefined ? [] : ["--target", b.target]),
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
