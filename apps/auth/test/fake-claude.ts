// Claude's API as the workerd suite's key checks reach it (CLAUDE_API is https://claude.test): the
// pool's outbound service answers here, so tests reach no network and no real key is ever used. A key
// with "refused" in it is refused as Anthropic refuses one; with "away", Anthropic doesn't answer
// well; any other stand-in is taken.

/** claude.test's answer; undefined for any other host. */
function fakeClaude(request: Request): Response | undefined {
  const url = new URL(request.url);
  if (url.host !== "claude.test") return undefined;
  const key = request.headers.get("x-api-key") ?? "";
  if (request.method !== "GET" || url.pathname !== "/v1/models")
    return new Response("not here", { status: 404 });
  if (key.includes("refused"))
    return Response.json(
      {
        type: "error",
        error: { type: "authentication_error", message: "invalid x-api-key" },
      },
      { status: 401 },
    );
  if (key.includes("away"))
    return Response.json(
      {
        type: "error",
        error: { type: "overloaded_error", message: "Overloaded" },
      },
      { status: 529 },
    );
  return Response.json({ data: [], has_more: false });
}

export { fakeClaude };
