// How a plan's refusals and warnings read: the same words in git's `remote:` lines, the API's
// GitHub-shaped JSON (with a stable `code`), and a CI run refused for minutes, so a person or an
// agent reading any of them knows what's over, by how much, and what to do.
import type { Refusal, Warning } from "./plans";

/** The plan page's link, on this host. */
const link = (page: string | undefined, origin: string) =>
  page !== undefined && page !== "" ? `${origin}${page}` : undefined;

/** A refusal as one line of text for git (report-status or a remote: line) or a check run. */
export function gitLine(r: Refusal, origin: string): string {
  const l = link(r.page, origin);
  return `githost: ${r.message}${l !== undefined ? ` Plan and usage: ${l}` : ""}`;
}

/** A warning as one `remote:` line on a push. */
export function warningLine(
  w: Warning,
  page: string | undefined,
  origin: string,
): string {
  const l = link(page, origin);
  return `githost: ${w.message}${l !== undefined ? ` ${l}` : ""}`;
}

/** The fields a GitHub-shaped refusal carries (with `message`), `plan_limit` being ours. */
export function ghRefusal(
  r: Refusal,
  origin: string,
): { message: string; extra: Record<string, unknown> } {
  const l = link(r.page, origin);
  return {
    message: r.message,
    extra: {
      ...(l !== undefined ? { hint: `Plan and usage: ${l}` } : {}),
      plan_limit: {
        code: r.code,
        account: r.account,
        plan: r.plan,
        used: r.used,
        included: r.included,
        refused_at: r.refusedAt,
      },
    },
  };
}
