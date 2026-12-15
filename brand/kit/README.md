# githost brand kit

Every image the owner uploads to another service, in one place, with where each goes. The full kit (org avatar, favicon set and manifest, MCP icons, social card) and the script that renders it all from the G critter's masters follow; these two come first because the OAuth clients are being registered now.

## Where to upload what

| File | Where | The platform's rule |
| --- | --- | --- |
| `githost-oauth-google-120.png` | Google Cloud console → Google Auth Platform → Branding → App logo | Square, 120×120 px, PNG/JPEG/BMP, at most 1 MB. Google shows it in a circle, so the mark sits inside the central 80%. |
| `githost-oauth-github-512.png` | GitHub → Settings → Developer settings → OAuth Apps → githost → Application logo | PNG/JPEG/GIF, under 1 MB, at least 200×200 (GitHub recommends 500×500 or more). Shown in a round badge. Set **Badge background color** to `#071019`, the night tile, so the badge's edge disappears into the logo. |

Both are the night app icon: the G critter with its stem on the night tile (`#071019`), full bleed, the critter within the central 80% so a round crop never cuts it.
