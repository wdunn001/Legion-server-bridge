/**
 * Compose the native stage-host: load a layer-range stage in Node (proven
 * WASM-in-Node path), wrap it, and attach the serving loop to an already-
 * joined mesh peer. Returns the `cap.stageHost` fragment for the caller to
 * merge via `peer.setCap` so the mesh's planner/roster sees this host's range.
 *
 * Kept engine-side only: the caller (cli.ts) owns relay/TURN/room config and
 * the base cap; this just adds a stage host to an existing peer.
 */
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import type { Peer } from '@unstable-legion/core';
import { loadStage, createMemoryShardStore, type StageDescriptor } from '@unstable-legion/stage-runtime';
import { createNodeStageModule, createNodeFsFetch } from './wasmStage.js';
import { NodeStageClient } from './nodeStageClient.js';
import { attachStageHost, stageHostCapFragment } from './stageHost.js';

export interface StageHostEntryOptions {
  peer: Peer;
  /** Fully-formed descriptor: modelId, layer range, totalLayers, shardUrls. */
  descriptor: StageDescriptor;
  /** Directory the descriptor.shardUrls are read from (Node fs). */
  shardDir: string;
  /** KV context size committed at load time (advertised in the cap). */
  ctxSize: number;
  maxSessions?: number;
  log?: (line: string) => void;
}

export interface StageHostHandle {
  client: NodeStageClient;
  detach: () => void;
  /** Merge into the base cap via `peer.setCap({ ...base, stageHost })`. */
  capFragment: ReturnType<typeof stageHostCapFragment>;
  bytesDownloaded: number;
}

export async function startStageHost(opts: StageHostEntryOptions): Promise<StageHostHandle> {
  const log = opts.log ?? (() => undefined);
  const createModule = await createNodeStageModule();
  const shardDir = path.resolve(opts.shardDir);
  log(`[stage-host] loading ${opts.descriptor.modelId} [${opts.descriptor.layerStart},${opts.descriptor.layerEnd}) from ${shardDir}`);
  const stage = await loadStage(opts.descriptor, {
    createModule,
    fetchImpl: createNodeFsFetch(shardDir),
    shardStore: createMemoryShardStore(),
    baseUrl: pathToFileURL(shardDir + path.sep).href,
  });
  const client = new NodeStageClient(stage);
  const detach = attachStageHost({ peer: opts.peer, client, maxSessions: opts.maxSessions, log });
  const capFragment = stageHostCapFragment(client, opts.descriptor, opts.ctxSize, opts.maxSessions);
  log(`[stage-host] ready: isFirst=${client.isFirst} isFinal=${client.isFinal} nEmbd=${client.nEmbd} bytesDownloaded=${stage.bytesDownloaded}`);
  return { client, detach, capFragment, bytesDownloaded: stage.bytesDownloaded };
}
