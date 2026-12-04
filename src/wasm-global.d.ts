/**
 * Minimal ambient declaration for the `WebAssembly` surface `wasmStage.ts`
 * uses. Node 24 exposes `WebAssembly` as a global, but @types/node does not
 * declare it (TypeScript ships those types only in the `dom`/`webworker`
 * libs). Rather than pull all of `dom` into this Node-only project — which
 * would leak `window`/`document` globals and hide browser/Node confusion —
 * we declare just what we call: `instantiate`, the JSPI `Suspending` marker,
 * and the handle/import types.
 */
declare namespace WebAssembly {
  type Imports = Record<string, Record<string, unknown>>;
  interface Instance {
    readonly exports: Record<string, unknown>;
  }
  interface Module {}
  /** Present only when JSPI is enabled (Node: --experimental-wasm-jspi). */
  const Suspending: unknown;
  function instantiate(
    bytes: Uint8Array | ArrayBuffer,
    importObject?: Imports,
  ): Promise<{ instance: Instance; module: Module }>;
}
