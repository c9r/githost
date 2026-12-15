// A view's built page (views/*.html, from views/build.ts) imports as its text: the Text rule for
// **/*.html (config/wrangler-config.ts; vitest.config.ts for the tests), served as an MCP Apps
// resource (ui/ui.ts). A declaration of the module form, as lib's sql.d.ts is for .sql.
declare module "*.html" {
  const text: string;
  export default text;
}
