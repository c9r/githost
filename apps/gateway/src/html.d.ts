// A view's built page (mcp/views/*.html, from scripts/build.ts) imports as its text: wrangler's Text
// rule for **/*.html (wrangler.jsonc), served as an MCP Apps resource (mcp/mcp.ts).
declare module "*.html" {
  const html: string;
  export default html;
}
