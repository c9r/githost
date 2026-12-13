// Autolinks in rendered release notes, as GitHub's: `#n` and `owner/repo#n` (collab's REF and
// references(), issues/refs.ts), `@login` (collab's mentions(), issues/store.ts), and commit ids.
// Pure. Candidates come from the markdown source (bounded); the caller resolves them in one
// fixed call each (Repo issueKinds, Registry accounts, the engine's markdown call for ids) and
// `link` rewrites only text nodes of the sanitized HTML outside a, code and pre, escaping what it
// inserts. Foreign `owner/repo#n` are linked without a lookup (a lookup per repository would
// grow with the body, and say whether an issue exists in a repository the reader may not see).
import { REF, references, MAX_REFS } from "../issues/refs";
import { mentions } from "../issues/store";

/** Commit ids (7–40 hex) in prose; code spans and blocks are skipped. */
const SHA = /(?<![\w@/&#.-])([0-9a-f]{7,40})(?![\w-])/g;
const MENTION = /(?<![\w.`/])@([A-Za-z0-9][A-Za-z0-9._-]{0,99})/g;
/** At most this many mentions and commit ids are taken from one text. */
export const MAX_MENTIONS = 20;
export const MAX_SHAS = 20;

const prose = (t: string) =>
  t.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");

export interface Candidates {
  numbers: number[];
  logins: string[];
  shas: string[];
}

/** What one text might link: its local issue numbers, mentioned logins and commit id prefixes. */
export function candidates(text: string, full: string): Candidates {
  // Code spans and blocks out first, so a #n or @x in code doesn't take a lookup slot.
  const t = prose(text);
  const numbers = references(t)
    .filter(
      (r) => r.repo === null || r.repo.toLowerCase() === full.toLowerCase(),
    )
    .map((r) => r.number)
    .slice(0, MAX_REFS);
  const logins = mentions(t).slice(0, MAX_MENTIONS);
  const shas = [...new Set([...t.matchAll(SHA)].map((m) => m[1]!))].slice(
    0,
    MAX_SHAS,
  );
  return { numbers, logins, shas };
}

export interface Resolved {
  /** `owner/name` of this repository. */
  full: string;
  /** The web origin links point at. */
  origin: string;
  /** Issue numbers here that exist: true for a pull request. */
  issues: Map<number, boolean>;
  /** Logins that exist: their account type. */
  accounts: Map<string, "User" | "Bot" | "Organization">;
  /** Commit id prefix → full id, for those that name a commit here. */
  commits: Map<string, string>;
}

const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const enc = (s: string) => s.split("/").map(encodeURIComponent).join("/");

/** One text segment (already HTML-escaped by the renderer) with its references linked. */
function linkText(t: string, r: Resolved): string {
  const repoUrl = `${r.origin}/${enc(r.full)}`;
  const a = (href: string, text: string, cls: string) =>
    `<a href="${esc(href)}" class="${cls}">${text}</a>`;
  // One pass over the three patterns, leftmost first, so links never nest.
  const ref = new RegExp(REF.source, "g");
  const sha = new RegExp(SHA.source, "g");
  const men = new RegExp(MENTION.source, "g");
  let out = "";
  let at = 0;
  for (;;) {
    ref.lastIndex = sha.lastIndex = men.lastIndex = at;
    const hits = [ref.exec(t), sha.exec(t), men.exec(t)]
      .map((m, k) => (m !== null ? { m, k } : null))
      .filter((x) => x !== null);
    if (hits.length === 0) break;
    hits.sort((x, y) => x.m.index - y.m.index);
    const { m, k } = hits[0]!;
    let link: string | null = null;
    if (k === 0) {
      const [, repo, n] = m;
      if (repo !== undefined && repo.toLowerCase() !== r.full.toLowerCase())
        link = a(`${r.origin}/${enc(repo)}/issues/${n}`, m[0], "issue-link");
      else if (r.issues.has(Number(n)))
        link = a(
          `${repoUrl}/${r.issues.get(Number(n)) === true ? "pull" : "issues"}/${n}`,
          m[0],
          "issue-link",
        );
    } else if (k === 1) {
      const full = r.commits.get(m[1]!);
      if (full !== undefined)
        link = a(
          `${repoUrl}/commit/${full}`,
          `<code>${m[1]!.slice(0, 7)}</code>`,
          "commit-link",
        );
    } else {
      const login = m[1]!.replace(/[._-]+$/, "");
      const type = r.accounts.get(login.toLowerCase());
      if (type !== undefined)
        link =
          a(
            `${r.origin}/${type === "Organization" ? "orgs/" : ""}${encodeURIComponent(login)}`,
            `@${esc(login)}`,
            "user-mention",
          ) + m[0].slice(1 + login.length);
    }
    out += t.slice(at, m.index) + (link ?? m[0]);
    at = m.index + m[0].length;
  }
  return out + t.slice(at);
}

/** Sanitized HTML with its references linked: text nodes only, never inside a, code, pre, kbd or samp. */
export function link(html: string, r: Resolved): string {
  let skip = 0;
  return (
    html
      // Tags with quoted attributes: the serializer escapes `&` and `"` in values but not `>`.
      .split(/(<(?:[^>"']|"[^"]*"|'[^']*')*>)/)
      .map((part) => {
        if (part.startsWith("<")) {
          const m = /^<(\/?)(a|code|pre|kbd|samp)\b/i.exec(part);
          if (m !== null) skip = Math.max(0, skip + (m[1] === "/" ? -1 : 1));
          return part;
        }
        return skip > 0 || part === "" ? part : linkText(part, r);
      })
      .join("")
  );
}
