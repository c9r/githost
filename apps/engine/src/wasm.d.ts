// What cf's bundler gives an import of a `.wasm` file (its CompiledWasm rule): a compiled module.
// A module declaration, not a global: it types only those imports.
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
