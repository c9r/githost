// The web app manifest, with each icon's URL versioned (lib/icons.ts), so an installed app picks up
// a changed mark. Prerendered: a static file, no Worker call.
import type { APIRoute } from "astro";
import { icon } from "../lib/icons";

export const prerender = true;

export const GET: APIRoute = () =>
  new Response(
    JSON.stringify(
      {
        id: "/",
        name: "githost",
        short_name: "githost",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: "#f4f1ea",
        theme_color: "#f4f1ea",
        icons: [
          {
            src: icon("/app-icon-day.svg"),
            type: "image/svg+xml",
            sizes: "any",
            purpose: "any",
          },
          {
            src: icon("/icon-day-192.png"),
            type: "image/png",
            sizes: "192x192",
            purpose: "any",
          },
          {
            src: icon("/icon-day-512.png"),
            type: "image/png",
            sizes: "512x512",
            purpose: "any",
          },
          {
            src: icon("/icon-maskable-512.png"),
            type: "image/png",
            sizes: "512x512",
            purpose: "maskable",
          },
        ],
      },
      null,
      2,
    ),
    { headers: { "content-type": "application/manifest+json" } },
  );
