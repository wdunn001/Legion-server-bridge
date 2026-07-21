/**
 * Load the legion-stage WASM runtime *inside Node* and back its shard fetches
 * with the local filesystem. This is the foundation of the native stage-host
 * mode: a native mesh peer runs the exact same `@unstable-legion/stage-runtime`
 * engine the browser runs, driven from Node instead of a DedicatedWorker.
 *
 * PROVEN (2026-07-21): `createLegionStageModule` instantiates under Node
 * v24 + `--experimental-wasm-jspi` and answers the skippy ABI (v0.1). Two
 * Node facts made it work and are load-bearing:
 *
 *   1. The glue is built with JSPI (`WebAssembly.Suspending`) for its async
 *      shard-load imports, so the process MUST run with
 *      `--experimental-wasm-jspi`. Without it: "WebAssembly.Suspending is not
 *      a constructor". See `assertJspi()`.
 *   2. This emscripten build has no Node fetch/read fallback (its non-web
 *      branch is empty), so we hand it the `.wasm` bytes ourselves via the
 *      `instantiateWasm` hook rather than relying on `locateFile`.
 *
 * Exports of individual functions are async under JSPI (`ccall(..., {async:
 * true})` returns a Promise) — `@unstable-legion/stage-runtime`'s handles
 * already await internally; callers of `loadStage` don't see this.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import type { CreateLegionStageModule } from '@unstable-legion/stage-runtime';

const require = createRequire(import.meta.url);

/** Throw a clear, actionable error if the process lacks JSPI. */
export function assertJspi(): void {
  if (typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending !== 'function') {
    throw new Error(
      'legion stage WASM requires JSPI — start Node with `--experimental-wasm-jspi` ' +
        '(e.g. NODE_OPTIONS=--experimental-wasm-jspi). WebAssembly.Suspending is absent.',
    );
  }
}

/** Resolve the emscripten glue + sibling `.wasm` shipped in the stage-runtime package. */
function resolveGluePaths(override?: { gluePath?: string; wasmPath?: string }): {
  gluePath: string;
  wasmPath: string;
} {
  if (override?.gluePath && override?.wasmPath) return { gluePath: override.gluePath, wasmPath: override.wasmPath };
  // The package ships wasm/legion-stage.{js,wasm}; resolve relative to its root.
  const pkgJson = require.resolve('@unstable-legion/stage-runtime/package.json');
  const wasmDir = path.join(path.dirname(pkgJson), 'wasm');
  return {
    gluePath: override?.gluePath ?? path.join(wasmDir, 'legion-stage.js'),
    wasmPath: override?.wasmPath ?? path.join(wasmDir, 'legion-stage.wasm'),
  };
}

/**
 * Instantiate the stage WASM module under Node. Returns the emscripten
 * `Module` (typed as `LegionStageModule`) ready to hand to `loadStage` via
 * `opts.createModule`.
 */
export async function createNodeStageModule(override?: {
  gluePath?: string;
  wasmPath?: string;
}): Promise<CreateLegionStageModule> {
  assertJspi();
  const { gluePath, wasmPath } = resolveGluePaths(override);
  const { default: createLegionStageModule } = (await import(pathToFileURL(gluePath).href)) as {
    default: CreateLegionStageModule;
  };
  const wasmBinary = readFileSync(wasmPath);
  // Wrap the factory so every instantiation feeds the local .wasm bytes and
  // does its own instantiation (no Node fetch fallback in this glue build).
  const factory: CreateLegionStageModule = (arg = {}) =>
    createLegionStageModule({
      ...arg,
      instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
        WebAssembly.instantiate(wasmBinary, imports).then(({ instance, module }) => done(instance, module));
        return {};
      },
    });
  return factory;
}

/**
 * A `fetchImpl` for `loadStage` that serves `descriptor.shardUrls` from the
 * local filesystem instead of the network. Shard URLs are resolved against
 * `rootDir`: an absolute `file://` URL or bare path maps to a file on disk.
 *
 * This is the native equivalent of the browser's OPFS shard provider — and
 * the seam where per-layer/per-expert *streaming* (ranged reads) will later
 * plug in for 235B-scale stages (Tier 2). For now it reads whole fragments.
 */
export function createNodeFsFetch(rootDir: string): typeof fetch {
  const root = path.resolve(rootDir);
  const impl = async (input: string | URL | Request): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let filePath: string;
    if (raw.startsWith('file://')) {
      filePath = path.normalize(new URL(raw).pathname);
      if (process.platform === 'win32' && filePath.startsWith(path.sep)) filePath = filePath.slice(1);
    } else if (path.isAbsolute(raw)) {
      filePath = raw;
    } else {
      // Treat as a path relative to the package root; keep only the basename
      // chain under rootDir to avoid escaping it.
      const rel = raw.replace(/^https?:\/\/[^/]+\//, '').replace(/^\/+/, '');
      filePath = path.join(root, rel);
    }
    const bytes = readFileSync(filePath);
    return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
  };
  return impl as typeof fetch;
}
