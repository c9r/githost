// Who reads a repository, as `repository` created events carry it to the index. Today's grants
// (reader, writer with ref patterns); plat-accounts' access table replaces them.
import type { WriterSpec } from "../directory/directory";

export type Collaborator = {
  login: string;
  role: string;
  refs: string[] | null;
};

/** Today's createRepo arguments as collaborators: a name in both lists is a writer. */
export function collaborators(
  writers: WriterSpec[],
  readers: string[],
): Collaborator[] {
  const out = new Map<string, Collaborator>();
  for (const r of readers) out.set(r, { login: r, role: "reader", refs: null });
  for (const w of writers) {
    const login = typeof w === "string" ? w : w.name;
    out.set(login, {
      login,
      role: "writer",
      refs: typeof w === "string" ? null : (w.refs ?? null),
    });
  }
  return [...out.values()];
}
