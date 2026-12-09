export const short = (oid: string | null | undefined, n = 8) => (oid ? oid.slice(0, n) : "");
export const ZERO = "0000000000000000000000000000000000000000";
export const isZero = (oid: string | null | undefined) => !oid || /^0+$/.test(oid);

/** `refs/heads/main` → `main`; tags and other refs keep enough to stay unambiguous. */
export function refName(ref: string): string {
  if (ref.startsWith("refs/heads/")) return ref.slice(11);
  if (ref.startsWith("refs/tags/")) return `tag ${ref.slice(10)}`;
  if (ref.startsWith("refs/reviews/")) return `review ${ref.slice(13)}`;
  return ref;
}

export const subject = (message: string) => message.split("\n", 1)[0] ?? "";
export const bodyOf = (message: string) => message.split("\n").slice(1).join("\n").trim();

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}
export function absolute(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}
export function relative(ms: number, now = Date.now()): string {
  const s = Math.round((now - ms) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function hue(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function describeUpdate(old: string, neu: string): "created" | "deleted" | "updated" {
  if (isZero(old)) return "created";
  if (isZero(neu)) return "deleted";
  return "updated";
}

/** The API names clone URLs by the host it was reached on (an internal binding for the UI); show this site's origin. */
export function cloneUrl(url: string, origin: string): string {
  try {
    const u = new URL(url);
    return origin + u.pathname;
  } catch {
    return url;
  }
}

export const repoPath = (repo: string) => `/r/${encodeURIComponent(repo)}`;
export const agentPath = (name: string) => `/agents/${encodeURIComponent(name)}`;
export const commitPath = (repo: string, oid: string) => `${repoPath(repo)}/commit/${oid}`;
export const reviewPath = (repo: string, id: string | number) => `${repoPath(repo)}/reviews/${encodeURIComponent(String(id))}`;
export function treePath(repo: string, ref: string, path = ""): string {
  const q = new URLSearchParams({ ref });
  if (path) q.set("path", path);
  return `${repoPath(repo)}/tree?${q}`;
}
export function blobPath(repo: string, ref: string, path: string): string {
  return `${repoPath(repo)}/blob?${new URLSearchParams({ ref, path })}`;
}
