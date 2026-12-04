/**
 * Standalone Node driver: run the legion-stage WASM on the CPU backend (no
 * navigator.gpu in Node -> pure CPU) and greedy-decode a fixed prompt. This is
 * the verifiable test for "is the WASM CPU path coherent?" — isolating the
 * browser garbage to the WebGPU backend. Inlines createNodeStageModule +
 * createNodeFsFetch from src/wasmStage.ts so it needs no TS build.
 *
 * Run: node --experimental-wasm-jspi cpu-coherence-driver.mjs <modelDir> <wasmDir>
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import {
  loadStageIncremental,
  parseLayerPackageManifest,
  fragmentsForRange,
  createMemoryShardStore,
} from '@unstable-legion/stage-runtime';

const MODEL_DIR = path.resolve(process.argv[2]);
const WASM_DIR = path.resolve(process.argv[3]);
const PROMPT = 'The capital of France is';
const N_DECODE = 8;
// native CPU reference for this prompt (Qwen3-0.6B greedy): " Paris. The capital of France is also"
const REF = [12095, 13, 576, 6722, 315, 9625, 374, 1083];

function assertJspi() {
  if (typeof WebAssembly.Suspending !== 'function')
    throw new Error('need --experimental-wasm-jspi');
}

async function createNodeStageModule(gluePath, wasmPath) {
  assertJspi();
  const { default: factoryRaw } = await import(pathToFileURL(gluePath).href);
  const wasmBinary = readFileSync(wasmPath);
  return (arg = {}) =>
    factoryRaw({
      ...arg,
      instantiateWasm(imports, done) {
        WebAssembly.instantiate(wasmBinary, imports).then(({ instance, module }) => done(instance, module));
        return {};
      },
    });
}

function createNodeFsFetch() {
  return async (input) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let filePath;
    if (raw.startsWith('file://')) {
      filePath = path.normalize(new URL(raw).pathname);
      if (process.platform === 'win32' && filePath.startsWith(path.sep)) filePath = filePath.slice(1);
    } else if (path.isAbsolute(raw)) {
      filePath = raw;
    } else {
      filePath = path.join(MODEL_DIR, raw.replace(/^https?:\/\/[^/]+\//, '').replace(/^\/+/, ''));
    }
    const range = arguments[1]?.headers?.Range;
    let bytes = readFileSync(filePath);
    if (range) {
      const m = /bytes=(\d+)-(\d+)?/.exec(range);
      if (m) { const s = +m[1], e = m[2] ? +m[2] : bytes.byteLength - 1; bytes = bytes.subarray(s, e + 1); }
    }
    return new Response(bytes, { status: range ? 206 : 200, headers: { 'content-length': String(bytes.byteLength) } });
  };
}

async function main() {
  const createModule = await createNodeStageModule(
    path.join(WASM_DIR, 'legion-stage.js'),
    path.join(WASM_DIR, 'legion-stage.wasm'),
  );
  const manifestJson = JSON.parse(readFileSync(path.join(MODEL_DIR, 'model-package.json'), 'utf8'));
  const manifest = parseLayerPackageManifest(manifestJson);
  const total = manifest.layer_count;
  const baseUrl = pathToFileURL(MODEL_DIR + path.sep).href;
  const frags = fragmentsForRange(manifest, baseUrl, 0, total, true, true, true);
  const desc = {
    modelId: manifest.model_id ?? 'qwen',
    layerStart: 0, layerEnd: total, totalLayers: total,
    shardUrls: frags.map((f) => f.url),
    shardHashes: frags.map((f) => f.sha256),
    shardBytes: frags.map((f) => f.bytes),
    shardRoles: frags.map((f) => f.role),
    shardChunks: frags.map((f) => f.chunks),
    ctxSize: 512,
  };
  console.log(`loading ${desc.modelId} [0,${total}) incremental on CPU backend...`);
  const stage = await loadStageIncremental(desc, {
    createModule,
    fetchImpl: createNodeFsFetch(),
    baseUrl,
    shardStore: createMemoryShardStore(),
    moduleExtras: { legionGatherMode: 0 },
  });
  const tokens = await stage.tokenize(PROMPT, true);
  console.log('prompt tokens:', tokens.join(' '));
  const positions = tokens.map((_, i) => i);
  const pf = await stage.prefill(tokens, positions);
  const out = [pf.predictedToken];
  let tok = pf.predictedToken;
  for (let i = 1; i < N_DECODE; i++) {
    const r = await stage.decodeStep(tok);
    tok = r.predictedToken;
    out.push(tok);
  }
  const text = await stage.detokenize(out);
  console.log('out tokens:', out.join(','));
  console.log('text:', JSON.stringify(text));
  console.log('REF tokens:', REF.join(','));
  const exact = out.length === REF.length && out.every((t, i) => t === REF[i]);
  console.log(exact ? 'RESULT: COHERENT (token-exact vs native CPU reference)' : 'RESULT: MISMATCH vs reference');
  await stage.dispose();
  process.exit(0);
}
main().catch((e) => { console.error('ERROR:', e?.stack || e); process.exit(1); });
