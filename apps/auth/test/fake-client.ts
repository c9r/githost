// An OAuth client as the workerd suite's authorizations reach it: the pool's outbound service answers
// its client ID metadata document here (client-document.ts fetches it), so tests reach no network.

/** The client's id: the URL of its metadata document. */
const CLIENT_ID = "https://client.example/oauth/client.json";
/** Its redirect: a native app's loopback listener (any port matches, RFC 8252 §7.3). */
const CLIENT_REDIRECT = "http://127.0.0.1:33418/callback";
/** A client whose document names another client_id. */
const LYING_CLIENT_ID = "https://client.example/oauth/liar.json";

/** client.example's documents; undefined for any other host. */
function fakeClient(request: Request): Response | undefined {
  const url = new URL(request.url);
  if (url.host !== "client.example") return undefined;
  if (url.href === CLIENT_ID)
    return Response.json({
      client_id: CLIENT_ID,
      client_name: "Example‮ Client",
      redirect_uris: [CLIENT_REDIRECT, "javascript:alert(1)"],
      token_endpoint_auth_method: "none",
    });
  if (url.href === LYING_CLIENT_ID)
    return Response.json({
      client_id: CLIENT_ID,
      redirect_uris: [CLIENT_REDIRECT],
    });
  return new Response("not found", { status: 404 });
}

export { CLIENT_ID, CLIENT_REDIRECT, LYING_CLIENT_ID, fakeClient };
