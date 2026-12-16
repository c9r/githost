// Scripted clients reach the instance (docs/selfhost/deploy.md, "Scripted clients"). Cloudflare's Browser
// Integrity Check refuses a request whose User-Agent it takes for a bot's, before the Worker sees it
// (Error 1010): Python's urllib is refused, though curl, git and Go's client get through. githost is an
// API and git host whose callers are mostly scripts, and it limits each address and credential itself, so
// the deploy turns the check off for the zone, and its end checks that a urllib-shaped request gets in.

/** The zone setting the deploy turns off. */
export const BROWSER_CHECK = "browser_check";

/** The User-Agent the end check sends: Python's urllib, the one Cloudflare's check was seen refusing. */
export const SCRIPTED_AGENT = "Python-urllib/3.13";

/** What the setting's read says to do: nothing when it's already off, else turn it off. */
export function browserCheckChange(value: unknown): "off" | null {
  return value === "off" ? null : "off";
}

/**
 * Why a scripted request to the instance didn't get in, or null when it did. A status the Worker gave
 * (anything but Cloudflare's own refusal page) counts as in: the check is that the edge lets it through.
 */
export function scriptedRefusal(status: number, body: string): string | null {
  if (status < 400) return null;
  if (/error code: 1010|Error 1010|browser_signature_banned/i.test(body))
    return `Cloudflare refused it (${status}, Error 1010: the zone's Browser Integrity Check)`;
  if (status === 403 && /cloudflare/i.test(body) && !/"type":/.test(body))
    return `Cloudflare refused it (${status}) before githost answered`;
  return null;
}
