// An object a caller named by its id that no listed pack holds: never pushed here, or dropped since
// (a kept tip removed, docs/api/archived-refs.md). The engine fails such a read in gix's words, as it
// fails one whose own history is broken, and only the caller's params tell the two apart: an id they
// carry is the caller's to get right (404), any other is the repository's fault, and stays a 502.
const ABSENT = /\bobject with id ([0-9a-f]{40}) could not be found/i;

/** The id `message` says is absent, when the caller's own `params` name it. */
function namedAbsent(
  message: string,
  params: Readonly<Record<string, unknown>>,
): string | undefined {
  const id = ABSENT.exec(message)?.[1];
  return id !== undefined && JSON.stringify(params).toLowerCase().includes(id)
    ? id
    : undefined;
}

/** What the caller is told. */
const absent = (id: string): string =>
  `no object ${id} in this repository: it was never pushed here, or it's gone`;

export { absent, namedAbsent };
