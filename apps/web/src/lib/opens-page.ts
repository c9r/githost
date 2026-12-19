/**
 * Whether the request is someone opening a page, which is what a visit is made of (the Inbox's
 * `POST /visit`): a GET for a document they went to, not one the browser fetched ahead in case, a
 * form's post, an image or a script's read. A browser too old to say (`Sec-Fetch-Dest`) is taken at
 * its Accept.
 */
export function opensPage(request: Request): boolean {
  const { headers, method } = request;
  if (method !== "GET") return false;
  const ahead = headers.get("sec-purpose") ?? headers.get("purpose") ?? "";
  if (ahead.includes("prefetch")) return false;
  const dest = headers.get("sec-fetch-dest");
  return dest === null
    ? (headers.get("accept") ?? "").includes("text/html")
    : dest === "document";
}
