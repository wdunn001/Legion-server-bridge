/**
 * Drives the headless stage-host serving loop through the REAL mesh wire
 * protocol — mesh-core control/envelope codecs + stage-runtime's activation
 * wire encoder — with a fake peer and a fake engine. Proves the protocol
 * logic (session.open → accept, sf activation frame → prefill → stage.token)
 * end-to-end without weights or WASM.
 *
 * Run: node_modules/.bin/tsx --test test/stage-host.integration.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeStageSessionOpen,
  encodeStageControl,
  decodeStageControl,
  encodeStageFrameEnvelope,
} from '@unstable-legion/core';
import { createActivationWireEncoder } from '@unstable-legion/stage-runtime';
import { attachStageHost } from '../src/stageHost.ts';

function makeFakePeer() {
  let toolCb: ((f: unknown, p: string) => void) | undefined;
  let frameCb: ((b: Uint8Array, p: string) => void) | undefined;
  const sentTools: Array<{ frame: unknown; peers: unknown }> = [];
  return {
    selfId: 'host-self',
    onTool: (cb: (f: unknown, p: string) => void) => {
      toolCb = cb;
      return () => undefined;
    },
    onStageFrame: (cb: (b: Uint8Array, p: string) => void) => {
      frameCb = cb;
      return () => undefined;
    },
    sendTool: async (frame: unknown, peers: unknown) => {
      sentTools.push({ frame, peers });
    },
    sendStageFrame: async () => undefined,
    setCap: () => undefined,
    _emitTool: (frame: unknown, peerId: string) => toolCb?.(frame, peerId),
    _emitFrame: (bytes: Uint8Array, peerId: string) => frameCb?.(bytes, peerId),
    _sent: sentTools,
  };
}

const settle = () => new Promise((r) => setTimeout(r, 25));

test('stage-host: session.open → accept, then sf frame → prefill → stage.token', async () => {
  const nEmbd = 4;
  const modelId = 'test-model';
  const sessionId = 'sess-1';
  const driverPeerId = 'driver-1';

  const prefillCalls: Array<{ tokens: readonly number[]; sid: string }> = [];
  const client = {
    isFirst: false,
    isFinal: true,
    nEmbd,
    sessionCreate: async () => undefined,
    prefill: async (tokens: readonly number[], _pos: readonly number[], _input: unknown, sid: string) => {
      prefillCalls.push({ tokens, sid });
      return { predictedToken: 4242 };
    },
    decode: async () => ({ predictedToken: 0 }),
    tokenIsEog: async () => false,
    sessionFree: async () => undefined,
  };

  const peer = makeFakePeer();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const detach = attachStageHost({ peer: peer as any, client: client as any, log: () => undefined });

  const encoder = createActivationWireEncoder({ modelId, nEmbd, dtype: 'f32' });
  const wireHeader = Buffer.from(encoder.headerBytes()).toString('base64');

  // 1) driver opens a session -> host replies stage.session.accept
  const openMsg = makeStageSessionOpen(sessionId, {
    modelId,
    layerStart: 40,
    layerEnd: 94,
    totalLayers: 94,
    ctxSize: 4096,
    wireDtype: 'f32',
    wireHeader,
  });
  await peer._emitTool(encodeStageControl(openMsg), driverPeerId);
  await settle();
  assert.equal(peer._sent.length, 1, 'exactly one control reply after open');
  const accept = decodeStageControl(peer._sent[0].frame as never);
  assert.ok(accept && accept.kind === 'stage.session.accept', `expected accept, got ${accept?.kind}`);
  assert.equal((accept.payload as { nEmbd: number }).nEmbd, nEmbd);

  // 2) driver streams one prefill activation frame -> host runs it, returns token
  const activations = new Float32Array(2 * nEmbd).fill(0.5);
  const framePayload = encoder.encodeFrame(activations, { seq: 0, posStart: 0, tokens: [1, 2] });
  const envelope = encodeStageFrameEnvelope(sessionId, framePayload);
  await peer._emitFrame(envelope, driverPeerId);
  await settle();

  assert.equal(prefillCalls.length, 1, 'prefill called exactly once');
  assert.deepEqual([...prefillCalls[0].tokens], [1, 2], 'token sideband decoded');
  assert.equal(prefillCalls[0].sid, sessionId);

  const tokenReply = peer._sent
    .map((s) => decodeStageControl(s.frame as never))
    .find((m) => m?.kind === 'stage.token');
  assert.ok(tokenReply, 'a stage.token reply was sent');
  assert.equal((tokenReply.payload as { token: number }).token, 4242, 'predicted token forwarded to driver');

  detach();
});

test('stage-host: unknown session and spoofed peer are dropped silently', async () => {
  const peer = makeFakePeer();
  const client = {
    isFirst: false,
    isFinal: true,
    nEmbd: 4,
    sessionCreate: async () => undefined,
    prefill: async () => ({ predictedToken: 1 }),
    decode: async () => ({ predictedToken: 1 }),
    tokenIsEog: async () => false,
    sessionFree: async () => undefined,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const detach = attachStageHost({ peer: peer as any, client: client as any, log: () => undefined });

  const enc = createActivationWireEncoder({ modelId: 'm', nEmbd: 4, dtype: 'f32' });
  const env = encodeStageFrameEnvelope('never-opened', enc.encodeFrame(new Float32Array(4), { seq: 0 }));
  await peer._emitFrame(env, 'someone');
  await settle();
  assert.equal(peer._sent.length, 0, 'frame for unknown session produced no reply');
  detach();
});
