// Migration SQL files (migrations/<aspect>/NNNN-name.sql) import as their text: each Worker that
// imports the queue bundles them with a Text rule for **/*.sql (apps/gateway/wrangler.jsonc).
declare module "*.sql" {
  const sql: string;
  export default sql;
}
