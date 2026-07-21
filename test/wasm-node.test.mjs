/**
 * Regression guard for the load-bearing fact behind the native stage-host:
 * the legion-stage WASM engine instantiates under Node and answers the
 * skippy ABI. If this breaks, the whole "run the browser stage runtime in
 * Node" architecture (src/wasmStage.ts) is invalid.
 *
 * Requires `--experimental-wasm-jspi` (the glue uses WebAssembly.Suspending
 * for async shard loads). Run: node --experimental-wasm-jspi --test test/
 *
 * Uses direct paths to the sibling stage-runtime package's shipped wasm so
 * it runs without a full workspace install; production code
 * (src/wasmStage.ts) resolves the same files via the package export.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const GLUE =
  process.env.LEGION_STAGE_GLUE ??
  'H:/dev/legion-stage-runtime/packages/stage-runtime/wasm/legion-stage.js';
const WASM =
  process.env.LEGION_STAGE_WASM ??
  'H:/dev/legion-stage-runtime/packages/stage-runtime/wasm/legion-stage.wasm';

test('WASM glue is present', () => {
  assert.ok(existsSync(GLUE), `glue missing: ${GLUE}`);
  assert.ok(existsSync(WASM), `wasm missing: ${WASM}`);
});

test('JSPI is enabled', () => {
  assert.equal(
    typeof WebAssembly.Suspending,
    'function',
    'run with --experimental-wasm-jspi',
  );
});

test('stage WASM instantiates in Node and answers the skippy ABI', async () => {
  const { default: createLegionStageModule } = await import(pathToFileURL(GLUE).href);
  const wasmBinary = readFileSync(WASM);
  const Module = await createLegionStageModule({
    instantiateWasm(imports, done) {
      WebAssembly.instantiate(wasmBinary, imports).then(({ instance, module }) => done(instance, module));
      return {};
    },
  });
  assert.equal(typeof Module.cwrap, 'function');
  const major = await Module.ccall('legion_abi_version_major', 'number', [], [], { async: true });
  const minor = await Module.ccall('legion_abi_version_minor', 'number', [], [], { async: true });
  assert.equal(typeof major, 'number');
  assert.equal(typeof minor, 'number');
  assert.ok(major >= 0 && minor >= 0, `nonsensical ABI ${major}.${minor}`);
  console.log(`skippy ABI ${major}.${minor} — WASM-in-Node OK`);
});
