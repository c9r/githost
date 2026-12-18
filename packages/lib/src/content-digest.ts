// RFC 9530's Content-Digest, for sha-256: `Content-Digest: sha-256=:<base64>:`. A write states the
// digest of the body it sends, and an answer the digest of the content it describes (a HEAD's, that
// of the body a GET would send). githost keeps a sha256 as 64 lowercase hex, as R2 takes it, and
// converts at this boundary. Plain JavaScript (atob, btoa), so Workers, Containers and the backup
// image's Node, which resolves no package, share it by path.

/** The header's name. */
const CONTENT_DIGEST = "content-digest";

/** The header's value for a sha256 given as 64 hex. */
function contentDigest(sha256Hex: string): string {
  let raw = "";
  for (let i = 0; i < sha256Hex.length; i += 2)
    raw += String.fromCharCode(parseInt(sha256Hex.slice(i, i + 2), 16));
  return `sha-256=:${btoa(raw)}:`;
}

/**
 * The sha-256 a Content-Digest value states, as 64 lowercase hex, or undefined when it states none
 * that reads as one. The value is a Structured Fields dictionary, so it may name other algorithms
 * beside it, which are passed over.
 */
function sha256OfDigest(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  for (const member of value.split(",")) {
    const m = /^\s*sha-256\s*=\s*:([A-Za-z0-9+/]+={0,2}):\s*$/.exec(member);
    if (m === null) continue;
    let raw: string;
    try {
      raw = atob(m[1] ?? "");
    } catch {
      return undefined;
    }
    if (raw.length !== 32) return undefined;
    let hex = "";
    for (let i = 0; i < raw.length; i++)
      hex += raw.charCodeAt(i).toString(16).padStart(2, "0");
    return hex;
  }
  return undefined;
}

export { CONTENT_DIGEST, contentDigest, sha256OfDigest };
