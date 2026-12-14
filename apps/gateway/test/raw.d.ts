// A file's text, as Vite's `?raw` import gives it (test/batches.test.ts reads the wrangler configs).
declare module "*?raw" {
  const text: string;
  export default text;
}

// Vite's glob of files' text (test/shards.test.ts reads every gateway source), as the tests use it.
interface ImportMeta {
  glob<T>(
    pattern: string,
    options: { query: "?raw"; import: "default"; eager: true },
  ): Record<string, T>;
}
