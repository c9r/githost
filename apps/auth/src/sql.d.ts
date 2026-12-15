// Until @githost/lib carries this declaration (lib-2), auth keeps its own copy.
// Migration SQL files (migrations/<aspect>/NNNN-name.sql) import as their text: each Worker that
// imports the queue bundles them with a Text rule for **/*.sql (its cloudflare.config.ts).
declare module "*.sql" {
  const sql: string;
  export default sql;
}
