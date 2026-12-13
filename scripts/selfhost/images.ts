// Container images without Docker.
//
// A Durable Object-managed container's image must be a digest-pinned image in the account's own
// Cloudflare registry, `registry.cloudflare.com/<account-id>/<repository>@sha256:<digest>`
// (Cloudflare's image-management docs, modified 2026-12-08; wrangler 4.171's config validation
// says the same). GitHub Actions builds the images (.github/workflows/images.yml) and publishes them
// to GHCR. `pnpm selfhost` copies the one matching the checkout into the operator's registry over
// the OCI distribution API, using push credentials from
// `wrangler containers registries credentials`, and pins its digest in the generated config.
//
// Which image matches the checkout: each image is tagged `src-<hash>`, where the hash covers every
// build input of its Dockerfile (the Dockerfile, everything it COPYs from the build context, and
// the toolchain files below if present), as `git ls-tree` sees them at HEAD. CI computes the tag
// with this same file, so a commit that doesn't touch an image reuses the image built before it.
//
//   node scripts/selfhost/images.ts tag <dockerfile>   prints the tag (used by the workflow)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdtempSync,
  openAsBlob,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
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

const git = (args: string[], cwd = root): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 << 20 });

/** `src-<24 hex>` for a Dockerfile at HEAD. Throws if an input isn't tracked by git. */
export function imageTag(dockerfile: string, cwd = root): string {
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
  return `src-${createHash("sha256").update(`${dockerfile}\n${listing}`).digest("hex").slice(0, 24)}`;
}

/** Inputs with uncommitted changes: an image built from HEAD wouldn't match the working tree. */
export function dirtyInputs(dockerfile: string, cwd = root): string[] {
  const inputs = dockerfileInputs(dockerfile, cwd);
  return git(["status", "--porcelain", "--", ...inputs], cwd)
    .split("\n")
    .filter(Boolean);
}

// ---- The OCI distribution API, as much as a copy needs ----

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];
const isIndex = (t: string) =>
  t === MANIFEST_TYPES[0] || t === MANIFEST_TYPES[1];
const sha256 = (buf: Buffer) =>
  `sha256:${createHash("sha256").update(buf).digest("hex")}`;

/** A manifest as the registry holds it: its bytes, media type and digest. */
export interface Manifest {
  bytes: Buffer;
  type: string;
  digest: string;
}

/** How a registry client authenticates: see `registry`. */
export interface RegistryAuth {
  basic?: string | undefined;
  token?: string | undefined;
}

/** The calls a copy makes of a registry. */
export interface RegistryClient {
  manifest(repo: string, ref: string): Promise<Manifest | null>;
  hasBlob(repo: string, digest: string): Promise<boolean>;
  blob(
    repo: string,
    digest: string,
  ): Promise<ReadableStream<Uint8Array> | null>;
  putBlob(
    repo: string,
    digest: string,
    size: number,
    body: Blob,
  ): Promise<void>;
  putManifest(
    repo: string,
    tag: string,
    manifest: { bytes: Buffer; type: string },
  ): Promise<string>;
}

/** An OCI descriptor: what a manifest names by digest. */
interface Descriptor {
  digest: string;
  size: number;
  platform?: { os?: string; architecture?: string };
}

/**
 * A registry client. `base` is "https://ghcr.io"; `auth` is `{ basic: "user:pass" }` (sent on every
 * request, as Cloudflare's registry takes it), `{ token: "user:pass" }` (sent only to the token
 * endpoint a 401's `WWW-Authenticate: Bearer` challenge names, as GHCR takes a personal access token
 * for a private package), or omitted for anonymous pulls through the same challenge.
 */
export function registry(
  base: string,
  {
    auth,
    fetch: f = fetch,
  }: { auth?: RegistryAuth; fetch?: typeof fetch } = {},
): RegistryClient {
  let bearer: string | undefined;
  const headers = (
    extra: Record<string, string> = {},
  ): Record<string, string> => ({
    ...extra,
    ...(auth?.basic !== undefined
      ? { authorization: `Basic ${Buffer.from(auth.basic).toString("base64")}` }
      : {}),
    ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}),
  });
  // A refusal while pulling: say what fixes it (pushes to Cloudflare's registry use basic auth).
  const denied = (status: number) =>
    (status !== 401 && status !== 403) || auth?.basic !== undefined
      ? ""
      : auth?.token !== undefined
        ? " (the registry refused GITHOST_GHCR_TOKEN: it needs read:packages, from a user who can see the package)"
        : " (a private package needs GITHOST_GHCR_TOKEN)";
  async function call(
    method: string,
    path: string,
    init: RequestInit & { headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const url = /^https?:/.test(path) ? path : `${base}${path}`;
    let res = await f(url, { method, ...init, headers: headers(init.headers) });
    if (
      res.status === 401 &&
      auth?.basic === undefined &&
      bearer === undefined
    ) {
      const ch = res.headers.get("www-authenticate") ?? "";
      const m = /^Bearer\s+(.*)$/i.exec(ch);
      const challenge = m?.[1];
      if (challenge === undefined) return res;
      // Both groups always match; an empty value ("") reads as unset.
      const {
        realm = "",
        service = "",
        scope = "",
      } = Object.fromEntries(
        [...challenge.matchAll(/(\w+)="([^"]*)"/g)].map(
          (x): [string, string] => [x[1] ?? "", x[2] ?? ""],
        ),
      );
      const t = new URL(realm);
      if (service !== "") t.searchParams.set("service", service);
      if (scope !== "") t.searchParams.set("scope", scope);
      const tr = await f(
        t,
        auth?.token !== undefined
          ? {
              headers: {
                authorization: `Basic ${Buffer.from(auth.token).toString("base64")}`,
              },
            }
          : {},
      );
      if (!tr.ok)
        throw new Error(`${base}: token ${tr.status}${denied(tr.status)}`);
      const tj = (await tr.json()) as { token?: string; access_token?: string };
      // An empty token ("") reads as none, as a missing one does.
      const got = tj.token ?? tj.access_token;
      bearer = got === "" ? undefined : got;
      res = await f(url, { method, ...init, headers: headers(init.headers) });
    }
    return res;
  }
  return {
    /** The manifest's raw bytes and media type, or null if absent. */
    async manifest(repo: string, ref: string) {
      const res = await call("GET", `/v2/${repo}/manifests/${ref}`, {
        headers: { accept: MANIFEST_TYPES.join(", ") },
      });
      if (res.status === 404) return null;
      if (!res.ok)
        throw new Error(
          `${base}/v2/${repo}/manifests/${ref}: ${res.status}${denied(res.status)}`,
        );
      const bytes = Buffer.from(await res.arrayBuffer());
      const type =
        (
          res.headers.get("content-type") ??
          (JSON.parse(bytes.toString()) as { mediaType?: string }).mediaType ??
          ""
        ).split(";")[0] ?? "";
      return { bytes, type, digest: sha256(bytes) };
    },
    async hasBlob(repo: string, digest: string) {
      const res = await call("HEAD", `/v2/${repo}/blobs/${digest}`);
      return res.ok;
    },
    async blob(repo: string, digest: string) {
      const res = await call("GET", `/v2/${repo}/blobs/${digest}`, {
        redirect: "follow",
      });
      if (!res.ok)
        throw new Error(`${base}/v2/${repo}/blobs/${digest}: ${res.status}`);
      return res.body;
    },
    /** Monolithic upload: POST for a session, then PUT the bytes (a Blob) with the digest. */
    async putBlob(repo: string, digest: string, size: number, body: Blob) {
      const start = await call("POST", `/v2/${repo}/blobs/uploads/`);
      if (start.status !== 202)
        throw new Error(
          `${base}: starting an upload to ${repo}: ${start.status} ${await start.text()}`,
        );
      const loc = new URL(start.headers.get("location")!, base);
      loc.searchParams.set("digest", digest);
      const put = await call("PUT", loc.href, {
        body,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(size),
        },
      });
      if (put.status !== 201)
        throw new Error(
          `${base}: uploading ${digest} to ${repo}: ${put.status} ${await put.text()}`,
        );
    },
    async putManifest(
      repo: string,
      tag: string,
      { bytes, type }: { bytes: Buffer; type: string },
    ) {
      const res = await call("PUT", `/v2/${repo}/manifests/${tag}`, {
        body: bytes,
        headers: { "content-type": type },
      });
      if (res.status !== 201)
        throw new Error(
          `${base}: putting ${repo}:${tag}: ${res.status} ${await res.text()}`,
        );
      return res.headers.get("docker-content-digest") ?? sha256(bytes);
    },
  };
}

/**
 * Copy `from.repo:from.ref` (one platform of it, if it's an index) to `to.repo:to.tag`.
 * Skips blobs the destination has, and everything if the tag already holds the same manifest.
 * Returns the destination manifest's digest.
 */
export async function copyImage({
  from,
  to,
  platform = { os: "linux", architecture: "amd64" },
  log = () => {},
}: {
  from: { client: RegistryClient; repo: string; ref: string; name: string };
  to: { client: RegistryClient; repo: string; tag: string; name: string };
  platform?: { os: string; architecture: string };
  log?: (line: string) => void;
}): Promise<string> {
  let m = await from.client.manifest(from.repo, from.ref);
  if (m === null) throw new Error(`no image ${from.name}:${from.ref}`);
  if (isIndex(m.type)) {
    const idx = JSON.parse(m.bytes.toString()) as { manifests: Descriptor[] };
    const pick = idx.manifests.find(
      (d) =>
        d.platform?.os === platform.os &&
        d.platform.architecture === platform.architecture,
    );
    if (pick === undefined)
      throw new Error(
        `${from.name}:${from.ref} has no ${platform.os}/${platform.architecture} image`,
      );
    m = await from.client.manifest(from.repo, pick.digest);
    if (m === null) throw new Error(`${from.name}@${pick.digest} is missing`);
  }
  const have = await to.client.manifest(to.repo, to.tag);
  if (have !== null && have.digest === m.digest) {
    log(`${to.name}:${to.tag} is already there`);
    return m.digest;
  }
  const doc = JSON.parse(m.bytes.toString()) as {
    config: Descriptor;
    layers: Descriptor[];
  };
  // Each blob is staged in a file and checked against its digest before it's uploaded: layers can
  // be hundreds of MB, and a file-backed Blob can be sent again if a request has to be retried.
  const stage = mkdtempSync(join(tmpdir(), "githost-image-"));
  try {
    for (const d of [doc.config, ...doc.layers]) {
      if (await to.client.hasBlob(to.repo, d.digest)) continue;
      log(
        `copying ${d.digest.slice(0, 19)} (${(d.size / 1048576).toFixed(1)} MiB)`,
      );
      const file = join(stage, d.digest.replace(":", "-"));
      const h = createHash("sha256");
      const body = Readable.fromWeb(
        (await from.client.blob(from.repo, d.digest))!,
      );
      body.on("data", (chunk: Buffer) => h.update(chunk));
      await pipeline(body, createWriteStream(file));
      if (`sha256:${h.digest("hex")}` !== d.digest)
        throw new Error(
          `${from.name}: blob ${d.digest} arrived with the wrong digest`,
        );
      await to.client.putBlob(
        to.repo,
        d.digest,
        d.size,
        await openAsBlob(file),
      );
      rmSync(file);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  await to.client.putManifest(to.repo, to.tag, m);
  return m.digest;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [cmd, dockerfile = ""] = process.argv.slice(2);
  if (cmd !== "tag" || dockerfile === "") {
    console.error(
      "usage: node scripts/selfhost/images.ts tag <dockerfile, relative to the repository root>",
    );
    process.exit(2);
  }
  console.log(imageTag(relative(root, join(root, dockerfile))));
}
