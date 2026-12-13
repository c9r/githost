// A small OCI registry for the dry run: it stands in for GHCR (anonymous pulls through a Bearer
// token challenge) and for the account's Cloudflare registry (Basic auth, as wrangler uses it), so
// the image copy runs for real over HTTP. It implements only what copyImage uses, from the OCI
// distribution spec; agreeing with it proves the copy follows our reading of the spec, not that
// GHCR or Cloudflare's registry agree (docs/selfhost/index.md, "What only a real deploy can prove").
import { createHash } from "node:crypto";
import { createServer, type OutgoingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

const sha = (b: Buffer) =>
  `sha256:${createHash("sha256").update(b).digest("hex")}`;
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const OCI_INDEX = "application/vnd.oci.image.index.v1+json";

/**
 * auth: "bearer" (GHCR-like) or { basic: "user:pass" } (Cloudflare-like). tokenBasic: with "bearer",
 * the token endpoint takes only these Basic credentials, like a private GHCR package.
 */
export async function startRegistry({
  auth,
  tokenBasic,
}: {
  auth: "bearer" | { basic: string };
  tokenBasic?: string | undefined;
}): Promise<{
  base: string;
  counts: { blobPuts: number; manifestPuts: number };
  close: () => Promise<void>;
  seed: (repo: string, tag: string, label: string) => string;
}> {
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<
    string,
    { bytes: Buffer; type: string | undefined }
  >(); // `${repo}@${ref}` -> { bytes, type }
  const uploads = new Map<string, boolean>();
  const counts = { blobPuts: 0, manifestPuts: 0 };
  let n = 0;
  const server = createServer(
    (req, res) =>
      void (async () => {
        const url = new URL(req.url!, "http://x");
        const send = (
          status: number,
          body: string | Buffer = "",
          headers: OutgoingHttpHeaders = {},
        ) => {
          res.writeHead(status, headers);
          res.end(body);
        };
        if (
          url.pathname === "/token" &&
          tokenBasic !== undefined &&
          req.headers.authorization !==
            `Basic ${Buffer.from(tokenBasic).toString("base64")}`
        )
          return send(401, "unauthorized");
        if (url.pathname === "/token")
          return send(200, JSON.stringify({ token: "dry-run-token" }), {
            "content-type": "application/json",
          });
        const h = req.headers.authorization ?? "";
        const okAuth =
          auth === "bearer"
            ? h === "Bearer dry-run-token"
            : h === `Basic ${Buffer.from(auth.basic).toString("base64")}`;
        if (!okAuth) {
          const repo =
            /^\/v2\/(.+?)\/(manifests|blobs)\//.exec(url.pathname)?.[1] ?? "";
          return send(
            401,
            "unauthorized",
            auth === "bearer"
              ? {
                  "www-authenticate": `Bearer realm="http://${req.headers.host}/token",service="dry",scope="repository:${repo}:pull"`,
                }
              : { "www-authenticate": 'Basic realm="dry"' },
          );
        }
        const body = await new Promise<Buffer>((r) => {
          const parts: Buffer[] = [];
          req.on("data", (d: Buffer) => parts.push(d));
          req.on("end", () => r(Buffer.concat(parts)));
        });
        let m: RegExpExecArray | null;
        if ((m = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(url.pathname)) !== null) {
          const key = `${m[1]}@${m[2]}`;
          if (req.method === "PUT") {
            const v = { bytes: body, type: req.headers["content-type"] };
            manifests.set(key, v);
            manifests.set(`${m[1]}@${sha(body)}`, v);
            counts.manifestPuts++;
            return send(201, "", { "docker-content-digest": sha(body) });
          }
          const v = manifests.get(key);
          if (v === undefined) return send(404);
          return send(200, req.method === "HEAD" ? "" : v.bytes, {
            "content-type": v.type,
            "docker-content-digest": sha(v.bytes),
          });
        }
        if (
          (m = /^\/v2\/(.+)\/blobs\/uploads\/(\d*)$/.exec(url.pathname)) !==
          null
        ) {
          if (req.method === "POST") {
            const id = String(++n);
            uploads.set(id, true);
            return send(202, "", {
              location: `/v2/${m[1]}/blobs/uploads/${id}`,
            });
          }
          const upload = m[2];
          if (
            req.method === "PUT" &&
            upload !== undefined &&
            uploads.has(upload)
          ) {
            const digest = url.searchParams.get("digest");
            if (sha(body) !== digest) return send(400, "digest mismatch");
            uploads.delete(upload);
            blobs.set(digest, body);
            counts.blobPuts++;
            return send(201, "", { "docker-content-digest": digest });
          }
          return send(404);
        }
        if (
          (m = /^\/v2\/(.+)\/blobs\/(sha256:[a-f0-9]{64})$/.exec(
            url.pathname,
          )) !== null
        ) {
          const digest = m[2];
          const b = digest === undefined ? undefined : blobs.get(digest);
          if (b === undefined) return send(404);
          return send(200, req.method === "HEAD" ? "" : b, {
            "content-length": String(b.length),
          });
        }
        send(404);
      })(),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    counts,
    close: () => new Promise<void>((r) => server.close(() => r())),
    /** Publish a small image as buildx does: an index with the amd64 image and an attestation. */
    seed(repo: string, tag: string, label: string): string {
      const config = Buffer.from(
        JSON.stringify({
          architecture: "amd64",
          os: "linux",
          config: { Labels: { label } },
        }),
      );
      const layer = Buffer.from(`dry-run layer for ${label}\n`.repeat(64));
      for (const b of [config, layer]) blobs.set(sha(b), b);
      const manifest = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: OCI_MANIFEST,
          config: {
            mediaType: "application/vnd.oci.image.config.v1+json",
            digest: sha(config),
            size: config.length,
          },
          layers: [
            {
              mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
              digest: sha(layer),
              size: layer.length,
            },
          ],
        }),
      );
      manifests.set(`${repo}@${sha(manifest)}`, {
        bytes: manifest,
        type: OCI_MANIFEST,
      });
      const index = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: OCI_INDEX,
          manifests: [
            {
              mediaType: OCI_MANIFEST,
              digest: sha(manifest),
              size: manifest.length,
              platform: { os: "linux", architecture: "amd64" },
            },
            {
              mediaType: OCI_MANIFEST,
              digest: sha(manifest),
              size: manifest.length,
              platform: { os: "unknown", architecture: "unknown" },
            },
          ],
        }),
      );
      manifests.set(`${repo}@${tag}`, { bytes: index, type: OCI_INDEX });
      return sha(manifest);
    },
  };
}
