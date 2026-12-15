// Matching an error by name, for errors that cross a route or an RPC boundary and lose their class
// (SubrequestBudgetExceeded above all). Interim copy of the gateway's crossed.ts until @githost/lib.
function isNamed(
  e: unknown,
  name: string,
): e is { name: string; message: string } {
  return (
    typeof e === "object" &&
    e !== null &&
    "name" in e &&
    e.name === name &&
    "message" in e &&
    typeof e.message === "string"
  );
}

export { isNamed };
