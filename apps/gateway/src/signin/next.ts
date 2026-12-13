// Where to go after signing in: a path on this site, or "/". Shared by the gateway's flow and the
// web UI's token sign-in. Browsers strip tabs and newlines from URLs and treat "\" as "/", so
// "/\t/evil.example" would become "//evil.example": no control characters or backslashes at all,
// and the path must resolve to this origin.

export function safeNext(v: unknown): string {
  if (
    typeof v !== "string" ||
    v.length > 2000 ||
    !v.startsWith("/") ||
    v.startsWith("//") ||
    /[\x00-\x1f\x7f\\]/.test(v)
  )
    return "/";
  try {
    const base = "https://githost.invalid";
    return new URL(v, base).origin === base ? v : "/";
  } catch {
    return "/";
  }
}
