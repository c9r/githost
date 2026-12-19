// A file's text in a browser's editor. A textarea has one kind of line ending and posts CRLF
// whatever the file had, so the page remembers the file's own and puts it back before anything is
// compared or saved: otherwise a one-line edit to a CRLF file would change every line of it.

export type Eol = "lf" | "crlf";

/** The line ending the file is written with, and whether it mixes them (saving then settles on one). */
export function eolOf(content: string): { eol: Eol; mixed: boolean } {
  const crlf = content.match(/\r\n/g)?.length ?? 0;
  const lf = (content.match(/\n/g)?.length ?? 0) - crlf;
  const cr = (content.match(/\r/g)?.length ?? 0) - crlf;
  return {
    eol: crlf > lf ? "crlf" : "lf",
    mixed: cr > 0 || (crlf > 0 && lf > 0),
  };
}

/** Text as the editor holds it: every line ending a single newline. */
export const toEditor = (content: string): string =>
  content.replace(/\r\n?/g, "\n");

/** The editor's text as the file is written. */
export const toFile = (typed: string, eol: Eol): string => {
  const t = toEditor(typed);
  return eol === "crlf" ? t.replace(/\n/g, "\r\n") : t;
};

/** The id git gives these bytes as a file, to tell a save that changes nothing. */
export async function blobId(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head);
  all.set(bytes, head.length);
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return [...sum].map((b) => b.toString(16).padStart(2, "0")).join("");
}
