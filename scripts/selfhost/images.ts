// The engine's and the runner's container images: their tags, and a client for the registry.
//
// A Durable Object-managed container's image must be a digest-pinned image in the account's own
// Cloudflare registry, `registry.cloudflare.com/<account-id>/<repository>@sha256:<digest>`
// (Cloudflare's image-management docs). `pnpm selfhost` builds each with Docker from the checkout,
// pushes it there, and pins its digest in the instance file.
//
// Each image is tagged `src-<hash>`, where the hash covers every build input of its Dockerfile
// (the Dockerfile, everything it COPYs from the build context, and the toolchain files below if
// present), as `git ls-tree` sees them at HEAD. So a deploy whose engine didn't change finds its
// image already in the registry, and builds nothing. CI (.github/workflows/images.yml) builds and
// pushes each image on every push to main that changes it, under the same tag, so a deploy usually
// finds it there.
//
//   node scripts/selfhost/images.ts tag <dockerfile>   prints the tag (used by the workflow)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** Files that change a Rust image's build without being COPYed by name, when present. */
const ALWAYS = [
  ".dockerignore",
  "rust-toolchain",
  "rust-toolchain.toml",
  ".cargo",
];

/**
 * The build context paths a Dockerfile reads: its COPY/ADD sources (not `--from=` stage copies),
 * relative to the context (the repository root here), plus the Dockerfile itself.
 */
export function dockerfileInputs(dockerfile: string, context = root): string[] {
  const text = readFileSync(join(context, dockerfile), "utf8").replace(
    /\\\n/g,
    " ",
  );
  const inputs = new Set<string>([dockerfile]);
  for (const line of text.split("\n")) {
    const m = /^\s*(COPY|ADD)\s+(.*)$/i.exec(line);
    if (m === null) continue;
    const [, , rest] = m;
    if (rest === undefined) throw new Error(`${dockerfile}: unparsed ${line}`);
    let args = rest.trim();
    if (args.startsWith("[")) args = (JSON.parse(args) as string[]).join(" ");
    const words = args.split(/\s+/).filter(Boolean);
    if (words.some((w) => /^--from=/i.test(w))) continue;
    const paths = words.filter((w) => !w.startsWith("--"));
    for (const src of paths.slice(0, -1)) {
      if (/^https?:\/\//.test(src))
        throw new Error(
          `${dockerfile}: remote ADD ${src} can't be hashed; copy it into the repository`,
        );
      const bare = src.replace(/^\.\//, "").replace(/\/+$/, "");
      const p = bare !== "" ? bare : ".";
      if (p === ".")
        throw new Error(
          `${dockerfile}: COPY . copies the whole repository; name what it needs`,
        );
      inputs.add(p);
    }
  }
  for (const p of ALWAYS) if (existsSync(join(context, p))) inputs.add(p);
  return [...inputs].sort();
}

/** A .dockerignore pattern as a regular expression over a context-relative path, as Docker reads it. */
function ignorePattern(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob.charAt(i);
    if (ch === "*" && glob.charAt(i + 1) === "*") {
      // `**/` is any number of directories, none included; a bare `**` is anything.
      if (glob.charAt(i + 2) === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * The COPY sources of a Dockerfile that the context's .dockerignore leaves out, so a build would
 * fail with "not found". Docker's rules: patterns in order, the last that matches a path or one of
 * its parent directories decides, and `!` lets a path back in. The Dockerfile and .dockerignore
 * themselves always reach the build.
 */
export function ignoredInputs(dockerfile: string, context = root): string[] {
  const file = join(context, ".dockerignore");
  if (!existsSync(file)) return [];
  const rules = readFileSync(file, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => {
      const keep = l.startsWith("!");
      const glob = (keep ? l.slice(1) : l)
        .trim()
        .replace(/^\/+/, "")
        .replace(/\/+$/, "");
      return { keep, re: ignorePattern(glob) };
    });
  const ignored = (path: string): boolean => {
    const parts = path.split("/");
    const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    let out = false;
    for (const { keep, re } of rules)
      if (prefixes.some((p) => re.test(p))) out = !keep;
    return out;
  };
  return dockerfileInputs(dockerfile, context).filter(
    (p) => p !== dockerfile && !ALWAYS.includes(p) && ignored(p),
  );
}

const git = (args: string[], cwd = root): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 << 20 });

/**
 * `src-<24 hex>` for a Dockerfile at HEAD, or one of its stages (`target`). Throws if an input isn't
 * tracked by git. Without a target the hash is what it always was, so a Dockerfile's own image keeps
 * its tag; a stage's folds its name in.
 */
export function imageTag(
  dockerfile: string,
  cwd = root,
  target?: string,
): string {
  const inputs = dockerfileInputs(dockerfile, cwd);
  const listing = git(["ls-tree", "-r", "HEAD", "--", ...inputs], cwd);
  for (const p of inputs) {
    if (ALWAYS.includes(p)) continue;
    const hit = listing.split("\n").some((l) => {
      const path = l.split("\t")[1];
      return path !== undefined && (path === p || path.startsWith(`${p}/`));
    });
    if (!hit)
      throw new Error(`${dockerfile} copies ${p}, which isn't committed`);
  }
  const named = target === undefined ? dockerfile : `${dockerfile}#${target}`;
  return `src-${createHash("sha256").update(`${named}\n${listing}`).digest("hex").slice(0, 24)}`;
}

/** Inputs with uncommitted changes: an image built from HEAD wouldn't match the working tree. */
export function dirtyInputs(dockerfile: string, cwd = root): string[] {
  const inputs = dockerfileInputs(dockerfile, cwd);
  return git(["status", "--porcelain", "--", ...inputs], cwd)
    .split("\n")
    .filter(Boolean);
}

// ---- The OCI distribution API: whether an image is in the registry, and its digest ----

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];

/** A manifest the registry holds: its digest. */
export interface Manifest {
  digest: string;
}

/** What selfhost asks of a registry. */
export interface RegistryClient {
  manifest(repo: string, ref: string): Promise<Manifest | null>;
  /** The repository's tags (none when it has no such repository). */
  tags(repo: string): Promise<string[]>;
  /** When `repo:ref`'s image was made (its config's `created`, ms since the epoch), or undefined. */
  created(repo: string, ref: string): Promise<number | undefined>;
}

/**
 * The image CI built last of those tagged `<tag>-<base digest>` (a stage on a moving base, built by
 * images.yml as the base moves): its tag and digest, or undefined when CI has built none for `tag`.
 * Newest by when it was made, since the base digests in the tags say nothing of order.
 */
export async function newestBuilt(
  reg: RegistryClient,
  repo: string,
  tag: string,
): Promise<{ tag: string; digest: string } | undefined> {
  let best: { tag: string; digest: string; at: number } | undefined;
  const undated: string[] = [];
  for (const t of (await reg.tags(repo)).filter((x) =>
    x.startsWith(`${tag}-`),
  )) {
    const m = await reg.manifest(repo, t);
    if (m === null) continue;
    const created = await reg.created(repo, t);
    if (created === undefined) undated.push(t);
    const at = created ?? 0;
    if (best === undefined || at > best.at)
      best = { tag: t, digest: m.digest, at };
  }
  // Newest is chosen by `created`: without it among several, the pick would be the registry's order.
  if (best !== undefined && best.at === 0 && undated.length > 1)
    throw new Error(
      `${repo}: ${undated.length} tags of ${tag} have no creation time to choose the newest by: ${undated.join(", ")}`,
    );
  return best === undefined
    ? undefined
    : { tag: best.tag, digest: best.digest };
}

/**
 * A client for Cloudflare's registry at `base`, with `auth.basic` ("user:password", from `cf
 * containers registries credentials generate`) sent on every request, as that registry takes it.
 */
export function registry(
  base: string,
  { auth }: { auth: { basic: string } },
): RegistryClient {
  const authorization = `Basic ${Buffer.from(auth.basic).toString("base64")}`;
  return {
    /** The manifest's digest, or null if `repo:ref` isn't there. */
    async manifest(repo: string, ref: string) {
      const url = `${base}/v2/${repo}/manifests/${ref}`;
      const res = await fetch(url, {
        headers: { authorization, accept: MANIFEST_TYPES.join(", ") },
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      return {
        digest:
          res.headers.get("docker-content-digest") ??
          `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      };
    },
    async tags(repo: string) {
      const all: string[] = [];
      let url: string | undefined = `${base}/v2/${repo}/tags/list?n=1000`;
      while (url !== undefined) {
        const res: Response = await fetch(url, { headers: { authorization } });
        if (res.status === 404) return [];
        if (!res.ok) throw new Error(`${url}: ${res.status}`);
        const body = (await res.json()) as { tags?: string[] | null };
        all.push(...(body.tags ?? []));
        // The next page, as the distribution API's Link header names it.
        const next = /<([^>]+)>;\s*rel="next"/.exec(
          res.headers.get("link") ?? "",
        )?.[1];
        url = next === undefined ? undefined : new URL(next, base).href;
      }
      return all;
    },
    async created(repo: string, ref: string) {
      const res = await fetch(`${base}/v2/${repo}/manifests/${ref}`, {
        headers: {
          authorization,
          accept: [
            "application/vnd.oci.image.manifest.v1+json",
            "application/vnd.docker.distribution.manifest.v2+json",
          ].join(", "),
        },
      });
      if (!res.ok) return undefined;
      const manifest = (await res.json()) as { config?: { digest?: string } };
      const config = manifest.config?.digest;
      if (config === undefined) return undefined;
      const blob = await fetch(`${base}/v2/${repo}/blobs/${config}`, {
        headers: { authorization },
      });
      if (!blob.ok) return undefined;
      const at = Date.parse(
        ((await blob.json()) as { created?: string }).created ?? "",
      );
      return Number.isNaN(at) ? undefined : at;
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [cmd, dockerfile = "", target] = process.argv.slice(2);
  if (cmd !== "tag" || dockerfile === "") {
    console.error(
      "usage: node scripts/selfhost/images.ts tag <dockerfile, relative to the repository root> [stage]",
    );
    process.exit(2);
  }
  console.log(
    imageTag(
      relative(root, join(root, dockerfile)),
      root,
      target === "" ? undefined : target,
    ),
  );
}
