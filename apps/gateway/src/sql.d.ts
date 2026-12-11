// Migration SQL files (migrations/<aspect>/NNNN-name.sql) import as their text: wrangler's Text rule
// for **/*.sql (wrangler.jsonc), and src/migrate.ts applies them.
declare module "*.sql" {
  const sql: string;
  export default sql;
}
