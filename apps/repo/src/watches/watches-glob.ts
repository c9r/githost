// Path globs, as the gateway's watches/store.ts had them: rooted at the repository's top, `*` and
// `?` stay within a directory, `**` as a whole segment spans any number of them (so `**` then
// `/AGENTS.md` is every AGENTS.md, the top one included), and a trailing `/` means everything under
// that directory. Pure functions: the index key, a path's lookup keys, and the match.

/** A glob in its stored form, or null when it can't be one. */
function normalizeGlob(g: unknown): string | null {
  if (typeof g !== "string") return null;
  let s = g.trim().replace(/^\/+/, "");
  if (s.endsWith("/")) s = s + "**";
  if (s === "" || s.length > 256 || /[\0\\\n\r]/.test(s)) return null;
  const parts = s.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  if (parts.some((p) => p.includes("**") && p !== "**")) return null;
  return s;
}

const wild = (seg: string): boolean => /[*?]/.test(seg);

/** The index key: the glob's leading directories without a wildcard ("a/b/"), or the whole glob if it has none. */
function prefixOf(glob: string): string {
  const parts = glob.split("/");
  const i = parts.findIndex(wild);
  if (i < 0) return glob;
  return parts
    .slice(0, i)
    .map((p) => p + "/")
    .join("");
}

/** The index keys a path could be found under: "", each ancestor directory with its slash, and the path itself. */
function keysOf(path: string): string[] {
  const parts = path.split("/");
  const out = [""];
  let acc = "";
  for (const p of parts.slice(0, -1)) {
    acc += p + "/";
    out.push(acc);
  }
  out.push(path);
  return out;
}

const escape = (t: string): string => t.replace(/[.+^${}()|[\]\\]/g, "\\$&");

/** The bounded cache of compiled globs: one ring step tests at most REPO_GLOBS of them. */
const compiled = new Map<string, RegExp>();
const COMPILED_MAX = 2000;

function compile(glob: string): RegExp {
  const parts = glob.split("/");
  let src = "";
  parts.forEach((p, i) => {
    const last = i === parts.length - 1;
    if (p === "**") {
      // Any number of whole directories (zero included); last, anything below.
      src += last ? ".*" : "(?:[^/]+/)*";
      return;
    }
    src +=
      p
        .split(/([*?])/)
        .map((t) => (t === "*" ? "[^/]*" : t === "?" ? "[^/]" : escape(t)))
        .join("") + (last ? "" : "/");
  });
  // "a/**" matches everything under a/, not a itself: `.*` after "a/" needs one character.
  if (glob.endsWith("/**") && parts.length > 1)
    src = src.replace(/\.\*$/, ".+");
  return new RegExp("^" + src + "$");
}

/** Whether `path` matches `glob` (normalizeGlob's form). */
function matches(glob: string, path: string): boolean {
  let re = compiled.get(glob);
  if (re === undefined) {
    re = compile(glob);
    if (compiled.size >= COMPILED_MAX) compiled.clear();
    compiled.set(glob, re);
  }
  return re.test(path);
}

export { normalizeGlob, prefixOf, keysOf, matches };
