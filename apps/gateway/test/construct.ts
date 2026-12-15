// The one way a test makes a Durable Object that its creating call (initRepo, Account.create,
// RunnerQueue.init) didn't: construct it explicitly (src/construct.ts). Without this a guarded DO a
// test only names answers every call as absent and writes nothing, as it does for a made-up name.
export async function constructed<S extends { construct(): unknown }>(
  stub: S,
): Promise<S> {
  await stub.construct();
  return stub;
}
