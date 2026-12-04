/**
 * LIVE forward-pass test under Deno (built-in WebGPU + WASM + JSPI).
 * Loads a real layer-package as a single full stage and runs a real prefill,
 * proving the stage-runtime engine computes a real forward pass outside a
 * browser (on the workstation's GPU via Deno's WebGPU).
 *
 * Run:
 *   deno run -A --v8-flags=--experimental-wasm-jspi live-forward.ts <pkgDir> "<prompt>"
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadStage } from '@unstable-legion/stage-runtime';

const GLUE = 'H:/dev/legion-stage-runtime/packages/stage-runtime/wasm/legion-stage.js';
const WASM = 'H:/dev/legion-stage-runtime/packages/stage-runtime/wasm/legion-stage.wasm';

const pkgDir = path.resolve(Deno.args[0] ?? 'H:/dev/legion-test-models/olmoe-pkg');
const prompt = Deno.args[1] ?? 'The capital of France is';

const manifest = JSON.parse(readFileSync(path.join(pkgDir, 'model-package.json'), 'utf8'));
const totalLayers: number = manifest.layer_count;
console.log(`[live] ${manifest.model_id} — ${totalLayers} layers, nEmbd=${manifest.activation_width}`);

// Single full stage: metadata, embeddings, all layers, output (fragmentsForRange order).
const shardUrls: string[] = [
  manifest.shared.metadata.path,
  manifest.shared.embeddings.path,
  ...manifest.layers
    .slice()
    .sort((a: { layer_index: number }, b: { layer_index: number }) => a.layer_index - b.layer_index)
    .map((l: { path: string }) => l.path),
  manifest.shared.output.path,
];

// WASM module factory — feed .wasm bytes + JSPI instantiate (no Node fetch fallback).
const wasmBinary = readFileSync(WASM);
const { default: createLegionStageModule } = await import(pathToFileURL(GLUE).href);
const createModule = (arg: Record<string, unknown> = {}) =>
  createLegionStageModule({
    ...arg,
    instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
      WebAssembly.instantiate(wasmBinary, imports).then(({ instance, module }) => done(instance, module));
      return {};
    },
  });

// Serve shardUrls from local disk.
const fetchImpl = (async (input: string | URL) => {
  const raw = typeof input === 'string' ? input : input.toString();
  const rel = raw.replace(/^file:\/\//, '').replace(/^https?:\/\/[^/]+\//, '').replace(/^\/+/, '');
  const bytes = readFileSync(path.join(pkgDir, rel));
  return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
}) as unknown as typeof fetch;

console.log('[live] loading stage (WebGPU device request under Deno)…');
const t0 = performance.now();
const stage = await loadStage(
  {
    modelId: manifest.model_id,
    layerStart: 0,
    layerEnd: totalLayers,
    totalLayers,
    shardUrls,
    ctxSize: 2048,
  },
  { createModule, fetchImpl, baseUrl: pathToFileURL(pkgDir + path.sep).href },
);
console.log(`[live] stage loaded in ${((performance.now() - t0) / 1000).toFixed(1)}s — isFirst=${stage.isFirst} isFinal=${stage.isFinal} nEmbd=${stage.nEmbd}`);

const tokens = await stage.tokenize(prompt, true);
console.log(`[live] prompt="${prompt}" → ${tokens.length} tokens: [${tokens.slice(0, 12).join(', ')}${tokens.length > 12 ? '…' : ''}]`);

const positions = tokens.map((_, i) => i);
const t1 = performance.now();
const r = await stage.prefill(tokens, positions);
console.log(`[live] prefill in ${((performance.now() - t1) / 1000).toFixed(2)}s → predictedToken=${r.predictedToken}`);
if (r.predictedToken !== undefined) {
  const next = await stage.detokenize([r.predictedToken]);
  console.log(`[live] NEXT TOKEN: ${JSON.stringify(next)}`);

  // A few greedy decode steps for a legible continuation.
  let tok = r.predictedToken;
  let out = next;
  for (let i = 0; i < 12; i++) {
    if (await stage.tokenIsEog(tok)) break;
    const d = await stage.decodeStep(tok);
    if (d.predictedToken === undefined) break;
    tok = d.predictedToken;
    out += await stage.detokenize([tok]);
  }
  console.log(`[live] CONTINUATION: "${prompt}${out}"`);
}
await stage.dispose();
console.log('[live] done.');
