// The `ci` queue's consumer (index.ts's CONSUMERS): ci/trigger.ts turns the router's `push` and
// `pull_request` envelopes (MODEL.md §5) into dispatches.
export { ciConsumer } from "./trigger";
