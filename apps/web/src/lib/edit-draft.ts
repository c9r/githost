// What someone has typed into the file editor and not committed, kept in their browser tab
// (sessionStorage), so signing in again, following a link or a reload doesn't lose it. Closing the
// tab would: the editor asks first (beforeunload).
//
// It's one person's, on a computer that may not be:
// - signing out removes every draft, in every open tab (`signedOut`);
// - a page opened by another account removes what the last one left (`sweep`);
// - a session that only ends keeps it, for the same person signing in again. Nothing shows it to
//   anyone else meanwhile.

const PREFIX = "githost:edit:";
const CHANNEL = "githost:signed-out";

export interface Draft {
  /** Who typed it. */
  login: string;
  /** The blob they opened, and its line ending: restored with the text, never the file's of now. */
  base: string;
  eol: string;
  name: string;
  content: string;
  summary: string;
  description: string;
  /** Posted to be committed: removed once a commit answers. */
  sent: boolean;
}

/** A draft's fields by their form names. */
export const FIELDS = [
  "base",
  "eol",
  "name",
  "content",
  "summary",
  "description",
] as const;

type Store = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

const keys = (store: Store): string[] => {
  const found: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k?.startsWith(PREFIX) === true) found.push(k);
  }
  return found;
};

const parse = (s: string | null): Draft | undefined => {
  if (s === null) return undefined;
  try {
    const d = JSON.parse(s) as Partial<Record<keyof Draft, unknown>> | null;
    if (d === null || typeof d !== "object") return undefined;
    if (typeof d.login !== "string" || typeof d.sent !== "boolean")
      return undefined;
    if (!FIELDS.every((f) => typeof d[f] === "string")) return undefined;
    return d as Draft;
  } catch {
    return undefined;
  }
};

export function keep(store: Store, where: string, draft: Draft): void {
  store.setItem(PREFIX + where, JSON.stringify(draft));
}

/** The draft `login` left at `where`; another person's is never answered. */
export function kept(
  store: Store,
  where: string,
  login: string,
): Draft | undefined {
  const d = parse(store.getItem(PREFIX + where));
  return d?.login === login ? d : undefined;
}

export function drop(store: Store, where: string): void {
  store.removeItem(PREFIX + where);
}

/** Whether this tab holds any. */
export const holds = (store: Store): boolean => keys(store).length > 0;

/** Every draft, gone. */
export function clear(store: Store): void {
  for (const k of keys(store)) store.removeItem(k);
}

/** On a page `login` opened: what anyone else left goes, and, after a commit, what was sent for it. */
export function sweep(store: Store, login: string, committed: boolean): void {
  for (const k of keys(store)) {
    const d = parse(store.getItem(k));
    if (d === undefined || d.login !== login || (committed && d.sent))
      store.removeItem(k);
  }
}

/** This tab is signing out: its drafts go, and the other tabs are told. */
export function signedOut(store: Store): void {
  clear(store);
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage(null);
  channel.close();
}

/** Another tab signed out. */
export function onSignedOut(then: () => void): void {
  new BroadcastChannel(CHANNEL).addEventListener("message", then);
}
