// A file's text, as Vite's `?raw` import gives it (test/batches.test.ts reads the wrangler configs).
declare module "*?raw" {
  const text: string;
  export default text;
}
