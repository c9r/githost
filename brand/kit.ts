// The upload files: one per slot on another service, each held to that service's rules as its documentation states
// them (brand/kit/README.md quotes each, with the link). brand/render.ts draws them; brand/test/kit.test.ts checks
// them. Every one is the same drawing, the night app icon run full bleed with the critter inside the central 80%,
// because every one of these slots crops it: to a circle (Google, GitHub's badge), a rounded square (GitHub's
// organization avatar, Claude), or a size of its own choosing.

export interface Upload {
  /** From the repository's root. */
  file: string;
  width: number;
  height: number;
  format: "png";
  /** The largest file the slot accepts, in bytes. */
  maxBytes: number;
  /** The smallest width and height the slot accepts or recommends. */
  minSide: number;
}

/** 1 MB as Google and GitHub count it: a decimal megabyte, the stricter reading. */
const MB = 1_000_000;

export const UPLOADS: readonly Upload[] = [
  // Google: "square and 120px by 120px", "not larger than 1MB", "JPG, PNG, and BMP".
  {
    file: "brand/kit/githost-oauth-google-120.png",
    width: 120,
    height: 120,
    format: "png",
    maxBytes: MB,
    minSide: 120,
  },
  // GitHub: "PNG, JPG, or GIF file under 1 MB", "at least 200px x 200px".
  {
    file: "brand/kit/githost-oauth-github-512.png",
    width: 512,
    height: 512,
    format: "png",
    maxBytes: MB,
    minSide: 200,
  },
  // GitHub, for profiles: "PNG, JPG, or GIF", "less than 1 MB", "smaller than 3000 by 3000 pixels", about 500 × 500.
  {
    file: "brand/kit/githost-github-org-500.png",
    width: 500,
    height: 500,
    format: "png",
    maxBytes: MB,
    minSide: 500,
  },
  // Stripe: "JPG or PNG format, less than 512kb in size, and equal to or greater than 128px by 128px".
  {
    file: "brand/kit/githost-stripe-icon-512.png",
    width: 512,
    height: 512,
    format: "png",
    maxBytes: 512 * 1000,
    minSide: 128,
  },
  // Claude's Connectors Directory publishes no rule for the listing's icon: square, large, and small enough for any.
  {
    file: "brand/kit/githost-claude-directory-512.png",
    width: 512,
    height: 512,
    format: "png",
    maxBytes: MB,
    minSide: 512,
  },
  // Claude, an MCP App's icon: a data: URI, "64 to 128 px and under 10 KB".
  {
    file: "brand/kit/githost-mcp-app-icon-128.png",
    width: 128,
    height: 128,
    format: "png",
    maxBytes: 10 * 1000,
    minSide: 64,
  },
];
