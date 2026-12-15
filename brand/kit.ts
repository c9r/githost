// The upload files: one per slot on another service, each held to that service's rules as its documentation states
// them (brand/kit/README.md quotes each, with the link). brand/render.ts draws them with resvg; brand/test/kit.test.ts
// checks them. Two drawings (the owner's spec, 2026-12-14):
//   icon       the night app icon, square, full bleed and opaque (apps/web/public/icon-night-512.png's drawing), for a
//              platform that pads or rounds it itself: GitHub puts "a square logo image inside of a circular badge",
//              and shows an organization as a rounded square
//   floating   the same drawing with the critter inside the central 80% and no tile: transparent, for Google, which
//              doesn't pad
//   bare       the icon's drawing at full size with no tile or tile glow, transparent: GitHub's OAuth logo, which sits on
//              its badge's own background color (the owner's upload)

export type Drawing = "icon" | "floating" | "bare";

export interface Upload {
  /** From the repository's root. */
  file: string;
  drawing: Drawing;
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

const icon = (
  file: string,
  side: number,
  maxBytes: number,
  minSide: number,
): Upload => ({
  file: `brand/kit/${file}`,
  drawing: "icon",
  width: side,
  height: side,
  format: "png",
  maxBytes,
  minSide,
});

export const UPLOADS: readonly Upload[] = [
  // Google: "square and 120px by 120px for the best display results", "not larger than 1MB", "JPG, PNG, and BMP".
  // 512 is the owner's call: square, and Google scales it down.
  {
    ...icon("githost-oauth-google-512.png", 512, MB, 120),
    drawing: "floating",
  },
  // GitHub: "PNG, JPG, or GIF file under 1 MB", "at least 200px x 200px".
  { ...icon("githost-oauth-github-512.png", 512, MB, 200), drawing: "bare" },
  // GitHub, for profiles: "PNG, JPG, or GIF", "less than 1 MB", "smaller than 3000 by 3000 pixels", about 500 × 500.
  icon("githost-github-org-500.png", 500, MB, 500),
  // Stripe: "JPG or PNG format, less than 512kb in size, and equal to or greater than 128px by 128px".
  icon("githost-stripe-icon-512.png", 512, 512 * 1000, 128),
  // Claude's Connectors Directory publishes no rule for the listing's icon: square, large, and small enough for any.
  icon("githost-claude-directory-512.png", 512, MB, 512),
  // Claude, an MCP App's icon: a data: URI, "64 to 128 px and under 10 KB".
  icon("githost-mcp-app-icon-64.png", 64, 10 * 1000, 64),
];
