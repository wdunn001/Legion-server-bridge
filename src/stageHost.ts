/**
 * Headless native stage-host serving loop — the Node port of the
 * framework-agnostic core of mesh-react's `useStageHost.ts`. It makes this
 * peer answer as the FINAL stage of a pipeline: a driver opens a session,
 * streams `sf` activation frames at this host's layer range, and this host
 * runs its slice and returns the predicted token directly to the driver
 * (`stage.token`) — the harness's proven direct-token-return topology.
 *
 * Reuses mesh-core's control/envelope codecs and stage-runtime's
 * activation-wire decoder unchanged; the only thing swapped for Node is the
 * engine surface (`NodeStageClient` over a StageHandle instead of a
 * DedicatedWorker `StageWorkerClient`).
 *
 * Scope of this first cut: single loaded stage, multi-session via the shared
 * model, `stage.session.open` (M2) + legacy `stage.load`, ping/stop. It does
 * NOT implement the admission queue, communal self-assembly, economy ledger,
 * or middle-stage forwarding — see docs/NATIVE-STAGE-HOST.md for the ladder.
 */
import {
  decodeStageControl,
  encodeStageControl,
  isStageControlFrame,
  decodeStageFrameEnvelope,
  makeStageReady,
  makeStageToken,
  makeStageProgress,
  makeStageStop,
  makeStagePong,
  makeStageSessionAccept,
  type Peer,
} from '@unstable-legion/core';
import {
  createActivationWireDecoder,
  type ActivationWireDecoder,
  type ActivationFrame,
} from '@unstable-legion/stage-runtime';
import { NodeStageClient } from './nodeStageClient.js';

interface HostSessionState {
  sessionId: string;
  driverPeerId: string;
  decoder?: ActivationWireDecoder;
  awaitingHeader: boolean;
  decodedCount: number;
  isFirst: boolean;
  isFinal: boolean;
  lastFrameAt: number;
}

export interface StageHostOptions {
  peer: Peer;
  client: NodeStageClient;
  /** Lane ceiling advertised on accept. First cut serves one at a time. */
  maxSessions?: number;
  /** Emit a stage.progress every N decoded tokens. */
  progressEveryN?: number;
  log?: (line: string) => void;
}

const b64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'));

/**
 * Wire this peer's stage-frame + control handlers. Returns a detach fn.
 * The caller is responsible for advertising `cap.stageHost` (see
 * `stageHostCapFragment`) when it joins the mesh.
 */
export function attachStageHost(opts: StageHostOptions): () => void {
  const { peer, client } = opts;
  const log = opts.log ?? (() => undefined);
  const maxSessions = opts.maxSessions ?? 1;
  const progressEveryN = opts.progressEveryN ?? 32;
  const sessions = new Map<string, HostSessionState>();

  async function freeSession(sessionId: string, reason: string): Promise<void> {
    if (!sessions.delete(sessionId)) return;
    await client.sessionFree(sessionId);
    log(`[stage-host] freed ${sessionId}: ${reason}`);
  }

  async function handleSessionOpen(p: { sessionId: string; wireHeader: string }, peerId: string, callId: string): Promise<void> {
    await client.sessionCreate(p.sessionId);
    const decoder = p.wireHeader ? createActivationWireDecoder(b64(p.wireHeader)) : undefined;
    sessions.set(p.sessionId, {
      sessionId: p.sessionId,
      driverPeerId: peerId,
      decoder,
      awaitingHeader: !decoder,
      decodedCount: 0,
      isFirst: client.isFirst,
      isFinal: client.isFinal,
      lastFrameAt: Date.now(),
    });
    await peer.sendTool(
      encodeStageControl(
        makeStageSessionAccept(
          p.sessionId,
          { nEmbd: client.nEmbd, isFirst: client.isFirst, isFinal: client.isFinal, activeSessions: sessions.size, maxSessions },
          callId,
        ),
      ),
      peerId,
    );
    log(`[stage-host] session.open ${p.sessionId} from ${peerId}`);
  }

  async function handleLegacyLoad(p: { sessionId: string }, peerId: string, callId: string): Promise<void> {
    await client.sessionCreate(p.sessionId);
    sessions.set(p.sessionId, {
      sessionId: p.sessionId,
      driverPeerId: peerId,
      awaitingHeader: true,
      decodedCount: 0,
      isFirst: client.isFirst,
      isFinal: client.isFinal,
      lastFrameAt: Date.now(),
    });
    await peer.sendTool(
      encodeStageControl(makeStageReady(p.sessionId, { isFirst: client.isFirst, isFinal: client.isFinal, nEmbd: client.nEmbd }, callId)),
      peerId,
    );
    log(`[stage-host] legacy load ${p.sessionId} from ${peerId}`);
  }

  const unsubTool = peer.onTool((frame, peerId) => {
    if (!isStageControlFrame(frame)) return;
    const decoded = decodeStageControl(frame);
    if (!decoded) return;
    if (decoded.kind === 'stage.load') void handleLegacyLoad(decoded.payload, peerId, decoded.callId);
    else if (decoded.kind === 'stage.session.open') void handleSessionOpen(decoded.payload, peerId, decoded.callId);
    else if (decoded.kind === 'stage.ping') void peer.sendTool(encodeStageControl(makeStagePong(decoded.payload.sessionId, decoded.payload.sentAtMs, decoded.callId)), peerId).catch(() => undefined);
    else if (decoded.kind === 'stage.stop') void freeSession(decoded.payload.sessionId, decoded.payload.reason);
  });

  const unsubFrame = peer.onStageFrame((raw, peerId) => {
    const envelope = decodeStageFrameEnvelope(raw);
    if (!envelope) return;
    const { sessionId, payload: bytes } = envelope;
    const state = sessions.get(sessionId);
    if (!state) return;
    // Spoof guard: only the peer that opened this session may drive it.
    if (peerId !== state.driverPeerId) return;
    state.lastFrameAt = Date.now();
    void (async () => {
      try {
        // First frame of a legacy session is its activation-wire header.
        if (state.awaitingHeader) {
          state.decoder = createActivationWireDecoder(bytes);
          state.awaitingHeader = false;
          log(`[stage-host] wire header ${sessionId}: modelId=${state.decoder.modelId} nEmbd=${state.decoder.nEmbd} dtype=${state.decoder.dtype}`);
          return;
        }
        if (!state.decoder) return;
        const frame = state.decoder.decodeFrameBytes(bytes);
        const act = frame.activations; // Float32Array, token-major [tokenCount x nEmbd]
        const input: ActivationFrame = {
          dtype: 'f32',
          layout: 'token-major',
          tokenCount: frame.tokenCount,
          payload: new Uint8Array(act.buffer, act.byteOffset, act.byteLength),
        };
        const tokens = frame.tokens ?? [];
        const positions = tokens.map((_, i) => (frame.posStart ?? 0) + i);
        const isPrefill = frame.seq === 0;
        const result = isPrefill
          ? await client.prefill(tokens, positions, input, sessionId)
          : await client.decode(tokens[0] ?? 0, input, sessionId);
        if (result.predictedToken === undefined) {
          throw new Error('final-stage host produced no predictedToken');
        }
        state.decodedCount += 1;
        const isEog = await client.tokenIsEog(result.predictedToken);
        await peer.sendTool(
          encodeStageControl(makeStageToken(sessionId, result.predictedToken, frame.seq, isEog, isEog ? 'eos' : undefined)),
          peerId,
        );
        if (state.decodedCount % progressEveryN === 0) {
          await peer.sendTool(encodeStageControl(makeStageProgress(sessionId, state.decodedCount, frame.seq)), peerId).catch(() => undefined);
        }
        if (isEog) await freeSession(sessionId, 'generation finished (eos)');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`[stage-host] serving error ${sessionId}: ${message}`);
        await peer.sendTool(encodeStageControl(makeStageStop(sessionId, message)), peerId).catch(() => undefined);
        await freeSession(sessionId, message);
      }
    })();
  });

  return () => {
    unsubTool();
    unsubFrame();
  };
}

/**
 * Build the `cap.stageHost` fragment to advertise this loaded stage. Merge
 * into the `MeshPeerCap` passed to `joinServerMesh`.
 */
export function stageHostCapFragment(
  client: NodeStageClient,
  descriptor: { modelId: string; layerStart: number; layerEnd: number; totalLayers: number },
  ctxSize: number,
  maxSessions = 1,
): {
  loadedStages: Array<{
    modelId: string;
    layerStart: number;
    layerEnd: number;
    includeEmbeddings: boolean;
    includeOutput: boolean;
    ctxSize: number;
    wireDtype: 'f32' | 'f16';
    maxSessions: number;
    activeSessions: number;
  }>;
} {
  return {
    loadedStages: [
      {
        modelId: descriptor.modelId,
        layerStart: descriptor.layerStart,
        layerEnd: descriptor.layerEnd,
        includeEmbeddings: client.isFirst,
        includeOutput: client.isFinal,
        ctxSize,
        wireDtype: 'f32',
        maxSessions,
        activeSessions: 0,
      },
    ],
  };
}
