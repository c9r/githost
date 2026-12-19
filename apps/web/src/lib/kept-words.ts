// What someone wrote, kept when their save didn't happen. A form answers a refused write by
// redirecting with `failed=`, and a post from someone signed out would go to sign in: either way the
// words went with it. The middleware (src/middleware.ts) reads the post's words here and answers
// with pages/-/kept.astro instead: why, the words to edit or copy, and the same form to send again.
// So every form keeps what's written in it, with nothing of its own to add. A page that draws itself
// again with the words in place does better, and isn't touched.

/** The fields people write prose in, by name. Only these: a secret's `value` is never shown back. */
export const PROSE: ReadonlySet<string> = new Set([
  "bio",
  "body",
  "commit_message",
  "content",
  "description",
  "markdown",
  "message",
  "note",
  "readme",
  "reason",
  "requests",
  "sentence",
  "text",
  "why",
]);
/** A title is shown to edit beside the prose, but a post of nothing else isn't one to keep. */
const TITLES: ReadonlySet<string> = new Set(["title", "commit_title"]);
/** Fields that hold a secret: never written into a page, so their form can't be sent again from it. */
const SECRET = /^(?:value|key)$|token|secret|password/;
/** The field a kept form carries: the account that wrote it, and the only one it's sent as. */
export const KEPT_AS = "kept_as";
/** Text areas that hold a list or a value rather than prose: not kept (kept-words.test.ts knows every one). */
export const NOT_PROSE: ReadonlySet<string> = new Set([
  "domains",
  "hosts",
  "options",
  "paths",
  "patterns",
  "repos",
  "value",
]);
/** The longest post read for its words, in bytes: past it, the answer is the form's own. */
const MOST = 2_000_000;

export interface KeptField {
  readonly name: string;
  readonly value: string;
  /** How it's drawn: prose in a text area, a title on one line, anything else carried unseen. */
  readonly as: "prose" | "title" | "hidden";
}
export interface Kept {
  /** Where the form was posted, and is sent again. */
  readonly action: string;
  readonly fields: readonly KeptField[];
  /** The account it may be sent again as; null when the words are only here to copy. */
  readonly sendAs: string | null;
  /** Whether the form also held a secret, which isn't kept. */
  readonly secret: boolean;
  /** Why it wasn't saved: the form's own reason, or what stood in the way. */
  readonly why: string;
  /** The page to go back to. */
  readonly back: string;
  readonly status: number;
  readonly signedOut: boolean;
}

/** The form's fields, its words marked and its secrets left out; null when nobody wrote anything. */
export function wordsOf(
  entries: Iterable<[string, unknown]>,
): { fields: KeptField[]; secret: boolean } | null {
  const fields: KeptField[] = [];
  let secret = false;
  const sent = [...entries];
  // An edit sends what it started from beside each field, as `<name>_was`: the same text in both is
  // nothing they wrote. A form sends CRLF, whatever it was given.
  const lines = (v: unknown) =>
    typeof v === "string" ? v.replace(/\r\n?/g, "\n") : undefined;
  const was = new Map(sent.map(([name, value]) => [name, lines(value)]));
  const untouched = (name: string, value: string) =>
    was.get(`${name}_was`) === lines(value);
  for (const [name, value] of sent) {
    if (typeof value !== "string" || name === KEPT_AS) continue;
    if (SECRET.test(name)) secret ||= value !== "";
    else
      fields.push({
        name,
        value,
        as: untouched(name, value)
          ? "hidden"
          : PROSE.has(name)
            ? "prose"
            : TITLES.has(name)
              ? "title"
              : "hidden",
      });
  }
  // A reaction's `content` is the emoji picked, not something written.
  if (fields.some((f) => f.name === "action" && f.value === "react"))
    return null;
  return fields.some((f) => f.as === "prose" && f.value.trim() !== "")
    ? { fields, secret }
    : null;
}

/**
 * Whether a request is a person's browser sending a form, whose words are worth reading: a page
 * navigation (a script's fetch handles its own answer), urlencoded (an upload's files couldn't be
 * sent again), and no larger than MOST.
 */
export function keepable(request: Request): boolean {
  const length = Number(request.headers.get("content-length") ?? "NaN");
  return (
    request.method === "POST" &&
    request.headers.get("sec-fetch-dest") === "document" &&
    (request.headers.get("content-type") ?? "").startsWith(
      "application/x-www-form-urlencoded",
    ) &&
    length <= MOST
  );
}

/**
 * Whether a page still has the words in it, as one that draws its form again does. Each field is
 * looked for by its longest run that HTML writes as it is: no quote, bracket, ampersand or line
 * break. One with no such run can't be found, so it counts as missing.
 */
export function showsWords(
  html: string,
  fields: readonly KeptField[],
): boolean {
  return fields
    .filter((f) => f.as === "prose" && f.value.trim() !== "")
    .every((f) => {
      const run = f.value
        .split(/[&<>"'`\r\n]/)
        .reduce((a, b) => (b.length > a.length ? b : a), "")
        .trim();
      return run !== "" && html.includes(run);
    });
}

/** What a thrown error says of the save: a service's own 403 or 404 is one, anything else a fault. */
function statusOf(error: unknown): number {
  if (typeof error !== "object" || error === null) return 500;
  // A page that hands a post on to the not-found page can't: its body is read (Astro's error).
  if (Reflect.get(error, "name") === "RewriteWithBodyUsed") return 404;
  const status: unknown = Reflect.get(error, "status");
  return status === 403 || status === 404 ? status : 500;
}

export interface Refusal {
  why: string;
  back: string;
  status: number;
  signedOut: boolean;
}

/**
 * Why a form's save didn't happen, when its answer would drop the words: `res` is the answer, or
 * null when the page threw `error`; `updating` when a deploy's changeover refused it, before anything
 * was done (lib/changeover.ts). Null when it was saved, or the answer still shows the words.
 */
export async function refusalOf(
  res: Response | null,
  error: unknown,
  from: URL,
  fields: readonly KeptField[],
  updating = false,
): Promise<Refusal | null> {
  const back = from.pathname + from.search;
  if (updating)
    return {
      why: "githost is updating, so this wasn't saved. Send it again in a minute.",
      back,
      status: 503,
      signedOut: false,
    };
  const because = (status: number): Refusal => ({
    why:
      status === 404
        ? "This page isn't here any more, or you can't see it now, so this wasn't saved."
        : status === 403
          ? "Your access doesn't reach this now, so this wasn't saved."
          : status === 429
            ? "You've sent a lot in a short time, so this wasn't saved. Wait a minute, then send it again."
            : status < 500
              ? "This wasn't saved."
              : "Something went wrong, and this may not have been saved. Look at the page in another tab before you send it again.",
    back,
    status,
    signedOut: false,
  });
  if (res === null) return because(statusOf(error));
  if (res.status >= 400) {
    const html = (res.headers.get("content-type") ?? "").startsWith("text/html")
      ? await res.clone().text()
      : "";
    return showsWords(html, fields) ? null : because(res.status);
  }
  const location = res.headers.get("location");
  if (res.status !== 303 || location === null) return null;
  const to = new URL(location, from);
  if (to.origin !== from.origin) return null;
  if (to.pathname === "/signin")
    return {
      why: "You were signed out, so this wasn't saved.",
      back,
      status: 401,
      signedOut: true,
    };
  const why = to.searchParams.get("failed");
  // With `done` beside it, part of it was saved: sending it all again would save that part twice.
  if (why === null || why === "" || to.searchParams.has("done")) return null;
  to.searchParams.delete("failed");
  return {
    why,
    back: to.pathname + to.search + to.hash,
    status: 422,
    signedOut: false,
  };
}
