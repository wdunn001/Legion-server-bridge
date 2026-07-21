/**
 * Wrap a `StageHandle` (loaded via `@unstable-legion/stage-runtime`'s
 * `loadStage` inside Node — see src/wasmStage.ts) into the small surface the
 * stage-host serving loop needs. In the browser this surface is
 * `StageWorkerClient` (a DedicatedWorker RPC wrapper); in Node we call the
 * StageHandle directly — no worker, no thread hop — so the "client" is a thin
 * per-session adapter over the handle's own session API.
 *
 * One `StageHandle` serves N concurrent generation sessions
 * (`createSession()` → independent KV), keyed here by the mesh sessionId.
 */
import type {
  StageHandle,
  StageSessionHandle,
  ActivationFrame,
  PrefillResult,
  DecodeResult,
} from '@unstable-legion/stage-runtime';

export class NodeStageClient {
  private readonly stage: StageHandle;
  private readonly sessions = new Map<string, StageSessionHandle>();

  constructor(stage: StageHandle) {
    this.stage = stage;
  }

  get isFirst(): boolean {
    return this.stage.isFirst;
  }
  get isFinal(): boolean {
    return this.stage.isFinal;
  }
  get nEmbd(): number {
    return this.stage.nEmbd;
  }

  /** Open an independent KV lane for `sessionId` on the shared model. */
  async sessionCreate(sessionId: string): Promise<void> {
    if (this.sessions.has(sessionId)) return;
    this.sessions.set(sessionId, await this.stage.createSession());
  }

  async prefill(
    tokens: readonly number[],
    positions: readonly number[],
    input: ActivationFrame | undefined,
    sessionId: string,
  ): Promise<PrefillResult> {
    return this.session(sessionId).prefill(tokens, positions, input);
  }

  async decode(token: number, input: ActivationFrame | undefined, sessionId: string): Promise<DecodeResult> {
    return this.session(sessionId).decodeStep(token, input);
  }

  async tokenIsEog(token: number): Promise<boolean> {
    return this.stage.tokenIsEog(token);
  }

  async sessionFree(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.sessions.delete(sessionId);
    await s.free().catch(() => undefined);
  }

  async dispose(): Promise<void> {
    for (const id of [...this.sessions.keys()]) await this.sessionFree(id);
    await this.stage.dispose().catch(() => undefined);
  }

  private session(sessionId: string): StageSessionHandle {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`no stage session for ${sessionId}`);
    return s;
  }
}
