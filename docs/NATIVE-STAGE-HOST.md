# Native stage-host mode for legion-server-bridge

Goal: make a native (Node) mesh peer that **hosts a stage** — loads a layer
range and serves activation frames for it over the mesh — so large MoE models
(Qwen3-235B) can run pipeline-parallel across a mix of browser peers and
high-RAM native peers. The native peer's advantage is `mmap` streaming of
experts (proven: 235B, 134 GB model, 46.7 GB resident), which browsers can't do.

## What's proven (2026-07-21)

**The legion-stage WASM engine runs inside Node.** `createLegionStageModule`
instantiates under Node v24 + `--experimental-wasm-jspi` and answers the skippy
ABI (v0.1). Guarded by `test/wasm-node.test.mjs` (3/3). Two Node facts, both
handled in `src/wasmStage.ts`:

1. The glue is built with **JSPI** (`WebAssembly.Suspending`) for async shard
   loads → the process MUST run with `--experimental-wasm-jspi`.
2. This emscripten build has no Node fetch/read fallback → we feed the `.wasm`
   bytes via the `instantiateWasm` hook.

**Consequence:** a native peer does NOT need a new Rust/N-API build or a
reimplementation of skippy-server's 592-line binary stage protocol. It runs the
*same* `@unstable-legion/stage-runtime` engine the browser runs, via
`loadStage(descriptor, { createModule, fetchImpl, shardStore })`, where:

- `createModule` = `createNodeStageModule()` (src/wasmStage.ts) — proven.
- `fetchImpl` = `createNodeFsFetch(layerPkgDir)` (src/wasmStage.ts) — serves
  `descriptor.shardUrls` from local disk. This is also the **Tier-2 streaming
  seam**: ranged reads for per-layer/per-expert streaming plug in here.
- `shardStore` = an in-memory or fs-backed `ShardStore` (`{get,put}`).

## Status (built + verified)

- **WASM-in-Node** — proven, `test/wasm-node.test.mjs` (3/3). `src/wasmStage.ts`.
- **Single-session serving loop** — the headless port of `useStageHost.ts`'s
  framework-agnostic core is **done and protocol-verified**:
  - `src/nodeStageClient.ts` — `StageHandle` → session client surface.
  - `src/stageHost.ts` — `attachStageHost()` serving loop (`stage.session.open`/
    `stage.load`/`ping`/`stop` + `sf` frame → `prefill`/`decode` → `stage.token`)
    + `stageHostCapFragment()`.
  - `src/stageHostEntry.ts` — `startStageHost()` composition (load stage in Node
    + attach + cap fragment).
  - `test/stage-host.integration.test.mts` (2/2) — drives the loop through the
    REAL mesh wire protocol (mesh-core codecs + stage-runtime activation-wire
    encoder) with a fake peer/engine: open→accept, real `sf` frame→`prefill`→
    `stage.token`, spoof/unknown-session drops. No weights/WASM needed.
  - All five modules typecheck against the real dep types.

**Remaining for a live end-to-end run:** (1) CLI `--engine=stage` wiring in
`cli.ts` (parse `--stage-descriptor`/`--shard-dir`, call `startStageHost`, merge
cap via `peer.setCap`) and start the process with `--experimental-wasm-jspi`;
(2) a weights-backed run against a real `runDriverStageSession` driver (proven
OLMoE/Qwen3-8B stages). Then the ladder below.

## The remaining work: a headless port of the host role

mesh-core (`@unstable-legion/core`, already a bridge dep) owns the pipeline
control plane and the **driver** role, but NOT the **host** role:

- `stageOrchestrator.ts` — the *driver* (runs stage 0, collects the final
  token). Its header explicitly notes the host-role loop is not implemented here.
- `stagePlanner.ts`, `communalAssembly.ts`, `communalTopology.ts`,
  `stageControl.ts`, `stageFrameEnvelope.ts` — planning, self-assembly claim
  math, the `stage.*` control protocol, and the `sf` envelope. All headless,
  all reusable as-is.

The **host role** is implemented in two React hooks in `packages/mesh-react`,
and porting them to headless Node is the build:

| Source (React) | Lines | What it owns | Bridge needs |
| --- | --- | --- | --- |
| `useStageHost.ts` | 1157 | `Map<sessionId, HostSession>`, per-session activation-wire decoder, `stage.session.open/accept/busy` control replies, `sf`-frame dispatch → `stage.prefill/decodeStep(..., sessionId)`, reply routing to the next peer | **Headless port** — the serving loop. Start with the single-session "legacy fused" path (one session, first-`sf`-frame decoder, fixed range) — the smallest working host — then add the session map + admission. |
| `useCommunalHost.ts` | 1003 | self-assembly claim loop (`communalHostClaim` + `buildCommunalTopology`), proactive `preloadStage`, retry/backoff, cap publication | **Headless port** — or skip initially: run a **fixed** layer range from a CLI flag instead of self-assembly. Add communal self-assembly later. |

Both hooks are state machines expressed in `useState/useRef/useEffect`; the port
is mechanical (hook state → plain object/closure state) but large. They already
call the headless mesh-core primitives above — the port carries no new protocol.

### Recommended build order

1. **Fixed-range single-session host** (smallest end-to-end): CLI
   `--engine=stage --stage-model=<layer-pkg dir> --layer-start N --layer-end M`.
   Load the StageHandle in Node (proven), advertise `cap.stageHost.loadedStages`,
   and port just the single-session serving path from `useStageHost.ts` (the
   "legacy fused" branch). Verify against a driver running `runDriverStageSession`
   — reuse the OLMoE / Qwen3-8B stages already proven multi-host.
2. **Session map + admission** — port the rest of `useStageHost.ts`.
3. **Communal self-assembly** — port `useCommunalHost.ts` (claim loop) so the
   native peer picks its own range from mesh coverage gaps.
4. **Tier-2 streaming** — swap `createNodeFsFetch` for a ranged/offset provider
   so 235B stages stream experts from disk instead of loading whole fragments
   (mirrors the browser OPFS expert-streaming provider in the stage-runtime PR).

## App integration: model dropdown

The 235B mesh model must surface as **another entry in the app's existing
model-selection dropdown** (`apps/chat`), discovered from its published
layer-package manifest (`wdunn001/legion-qwen3-235b-layer-package` on HF), the
same way `qwen3-8b` is selectable today. Selecting it drives a communal/pipeline
session across the mesh's stage hosts rather than a single local engine.

## Runtime requirement

The bridge process must start with `--experimental-wasm-jspi` when
`--engine=stage`. `assertJspi()` (src/wasmStage.ts) fails fast with an
actionable message otherwise.
