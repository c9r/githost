// The slice of node:async_hooks the gateway uses (workerd, nodejs_compat), without @types/node.
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, fn: () => R): R;
    getStore(): T | undefined;
  }
}
