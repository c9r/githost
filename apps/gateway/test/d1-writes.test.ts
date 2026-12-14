// The directory's writes keep backend-d1's shape (program projects/platform/notebooks/
// registry-design.md, "Batch means batch()"): each is one `write()` batch of Query<T> pieces, so it
// is one subrequest and one transaction. Checked on the source, since nothing at runtime would
// notice a second statement or a Promise.all of them until production's subrequest limit did: no
// file here runs a statement itself, fans calls out concurrently, or builds SQL in a template
// literal (backend-sql: a value spliced into a query must stand out).
import { describe, expect, it } from "vitest";
import accountsD1 from "../src/directory/accounts-d1.ts?raw";
import factsD1 from "../src/directory/facts-d1.ts?raw";
import reposD1 from "../src/directory/repos-d1.ts?raw";
import signinD1 from "../src/signin/signin-d1.ts?raw";

const FILES: Record<string, string> = {
  "src/directory/accounts-d1.ts": accountsD1,
  "src/directory/facts-d1.ts": factsD1,
  "src/directory/repos-d1.ts": reposD1,
  "src/signin/signin-d1.ts": signinD1,
};

/** The source without its comments, so prose may name what code may not do. */
const code = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("the directory's writes are one batch of Query<T> pieces", () => {
  for (const [path, src] of Object.entries(FILES))
    it(path, () => {
      const c = code(src);
      expect(c.length).toBeGreaterThan(0);
      // Statements run only through src/d1.ts's write() and primary(), each one batch.
      expect(c).not.toMatch(/\.(run|first|all|raw|exec|prepare|batch)\(/);
      expect(c).not.toMatch(/\bPromise\.(all|allSettled|race|any)\b/);
      expect(c).not.toMatch(/withSession\(/);
      // No template literals: SQL is concatenated strings with ? placeholders.
      expect(c).not.toContain("`");
    });
});
