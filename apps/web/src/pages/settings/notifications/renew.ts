import type { APIRoute } from "astro";

/**
 * The service worker's pushsubscriptionchange (src/sw/sw.ts): the browser renewed this device's
 * subscription. JSON `{old, subscription}`; the device keeps its name and quiet hours. A JSON
 * body can't come from another site's form (it needs CORS), so it needs no origin check.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  if (locals.me === null) return new Response(null, { status: 401 });
  let b: unknown;
  try {
    b = await request.json();
  } catch {
    return new Response(null, { status: 400 });
  }
  if (typeof b !== "object" || b === null || !("subscription" in b))
    return new Response(null, { status: 400 });
  const old = "old" in b && typeof b.old === "string" ? b.old : undefined;
  await locals.api.addPushDevice({
    subscription: b.subscription,
    ...(old !== undefined ? { renews: old } : {}),
  });
  return new Response(null, { status: 204 });
};
