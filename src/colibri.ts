/**
 * Generic OpenAI-SSE (text) → mesh bridge. colibrì is the reference
 * upstream, but this works against ANY OpenAI-compatible
 * `/v1/chat/completions` server that streams JSON-SSE text — ollama,
 * vLLM/sglang in OpenAI mode, llama.cpp server, LM Studio, colibrì's
 * `coli serve`, etc. Configure the advertised tool name per deployment
 * (`toolName`); the colibrì-flavoured default is `deep_answer`.
 *
 * The sibling of `bridge.ts` (the Codec/token-id bridge) for a very
 * different upstream contract: JSON-SSE **text** deltas — not Codec
 * msgpack token-id frames.
 *
 * Why a separate bridge instead of extending `engine_run`:
 *   - colibrì serves a 744B-class GLM-5.2 MoE from one native box. It is
 *     the mesh's "deep answer" escalation target, not the interactive
 *     path — seconds per token, not tens of tokens per second.
 *   - Browser peers have NO GLM-5.2 tokenizer, so the token-id + edge-
 *     detokenize contract the Codec bridge relies on cannot work here.
 *     colibrì already detokenizes server-side; we ship **text**.
 *
 * Delivery, two entry points (mirrors the Codec bridge's tool + `/ai`
 * split), both text-only so no browser tokenizer is required and no
 * mesh-core wire change is needed (`MeshChatMessage.bodyKind === 'text'`
 * already exists):
 *   1. `deep_answer` tool — a `tc` call returns the full answer as the
 *      tool result `content` (text). Askers set a generous timeout; a
 *      deep answer is a considered wait, not a live stream.
 *   2. `/ai @<nick> …` chat trigger — streams the answer back as
 *      throttled `sendChat` text updates so slow generation is visible.
 *
 * GLM-5.2 is a reasoning model: colibrì's gateway streams thinking as
 * `delta.reasoning_content` and the answer as `delta.content`. We keep
 * them separate — the answer is authoritative; reasoning is surfaced
 * only as optional progress.
 */
import type { MeshToolDescriptor, Peer, ToolRegistry } from '@unstable-legion/core';

export interface ColibriBridgeOptions {
  /** The local mesh peer this bridge attaches its tool to. */
  peer: Peer;
  /** The peer's tool registry. The bridge registers `deep_answer` here. */
  registry: ToolRegistry;
  /**
   * colibrì OpenAI-gateway base URL, e.g. `http://127.0.0.1:8099`.
   * The bridge appends `/v1/chat/completions`.
   */
  baseUrl: string;
  /** Model id the gateway expects (its `--model-id`, e.g. `glm-5.2-colibri`). */
  modelId: string;
  /** Sampling defaults, layered under the asker's args (args win). */
  defaults?: {
    max_tokens?: number;
    temperature?: number;
    top_p?: number;
  };
  /** Optional fixed system prompt prepended to every request. */
  systemPrompt?: string;
  /**
   * Name of the tool advertised in `cap.tools[]` and dispatched on `tc`.
   * Default `deep_answer` (colibrì's big-model semantic). Set per
   * deployment — e.g. a generic OpenAI peer might expose `ask_model`.
   */
  toolName?: string;
  /** Override the advertised tool description. */
  toolDescription?: string;
  /** Min ms between progressive `/ai` chat updates. Default 1500. */
  streamThrottleMs?: number;
  /**
   * Abort a generation if no new byte arrives for this long (ms). Guards
   * against a hung/crashed upstream holding the tool call open forever —
   * the deep model is slow, so this is an INACTIVITY timeout, not a total
   * cap. Default 120_000 (2 min without a single token = dead).
   */
  idleTimeoutMs?: number;
}

/** Build the text-answer tool descriptor advertised in `cap.tools[]`. */
export function deepAnswerDescriptor(
  modelId: string,
  baseUrl: string,
  toolName = 'deep_answer',
  description?: string,
): MeshToolDescriptor {
  return {
    name: toolName,
    description:
      description ??
      `Escalate a question to ${modelId} (served over an OpenAI-compatible endpoint at ${baseUrl}). ` +
        'Returns a TEXT answer. May be slow (seconds per token for a large model) — expect a considered wait. ' +
        'Use for depth, hard reasoning, or structured extraction.',
    inputSchema: {
      type: 'object',
      required: ['user'],
      properties: {
        system: { type: 'string', description: 'Optional system prompt prepended to the user content.' },
        user: { type: 'string', description: 'The question or task.' },
        max_tokens: { type: 'integer', minimum: 1, maximum: 4096 },
        temperature: { type: 'number', minimum: 0, maximum: 2 },
        top_p: { type: 'number', minimum: 0, maximum: 1 },
      },
      additionalProperties: false,
    },
  };
}

export interface ColibriAnswer {
  text: string;
  reasoning: string;
  tokens: number;
  finish_reason?: string;
  model: string;
}

/**
 * Wire `deep_answer` on this peer + an `/ai` chat responder. Returns a
 * `dispose()` that unregisters the tool and detaches the chat listener.
 */
export function createColibriBridge(opts: ColibriBridgeOptions): () => void {
  const { peer, registry, baseUrl, modelId, defaults, systemPrompt } = opts;
  const endpoint = `${baseUrl.replace(/\/$/, '')}/v1/chat/completions`;
  const throttleMs = opts.streamThrottleMs ?? 1500;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 120_000;
  const toolName = opts.toolName ?? 'deep_answer';

  registry.register({
    descriptor: deepAnswerDescriptor(modelId, baseUrl, toolName, opts.toolDescription),
    validate: (args) => {
      if (typeof args.user !== 'string' || !args.user) return 'user must be a non-empty string';
      if (args.system !== undefined && typeof args.system !== 'string') return 'system must be a string';
      return null;
    },
    handler: async (args) => {
      const answer = await streamColibri({ endpoint, modelId, systemPrompt, args, defaults, idleTimeoutMs });
      // Tool result is text-only — the asker renders it directly, no
      // tokenizer, no frame decode.
      return { content: answer satisfies ColibriAnswer };
    },
  });

  // `/ai @<nick> …` chat responder — same bucketing as the Codec
  // bridge: respond when directed at us, or on broadcast only if the
  // sender has no LLM of its own. Streams text back progressively.
  const unsubChat = peer.onChat((msg, peerId) => {
    if (peerId === peer.selfId) return;
    if (msg.bodyKind !== 'text' || typeof msg.text !== 'string') return;
    if (!msg.text.startsWith('/ai ')) return;
    if (msg.to && msg.to !== peer.selfId) return;
    const directed = msg.to === peer.selfId;
    if (!directed) {
      const senderCap = peer.roster.get(peerId);
      if (senderCap?.available) return;
    }
    let prompt = msg.text.slice(4).trim();
    const atMatch = /^@\S+\s+(.*)$/s.exec(prompt);
    if (atMatch) prompt = atMatch[1]!;
    if (!prompt) return;

    const replyTo = directed ? peerId : '';
    let lastFlush = 0;
    let flushed = '';
    const flush = (full: string, force: boolean) => {
      const now = Date.now();
      if (!force && (now - lastFlush < throttleMs || full === flushed)) return;
      lastFlush = now;
      flushed = full;
      void peer
        .sendChat({ to: replyTo, bodyKind: 'text', text: full }, directed ? peerId : undefined)
        .catch(() => {});
    };

    void streamColibri({
      endpoint,
      modelId,
      systemPrompt,
      args: { user: prompt },
      defaults,
      idleTimeoutMs,
      onDelta: (a) => flush(a.text, false),
    })
      .then((a) => flush(a.text || '[deep model returned no answer]', true))
      .catch((err) => {
        const errMsg = err instanceof Error ? err.message : String(err);
        void peer
          .sendChat({ to: replyTo, bodyKind: 'text', text: `[deep_answer error] ${errMsg}` }, directed ? peerId : undefined)
          .catch(() => {});
      });
  });

  return () => {
    registry.unregister(toolName);
    unsubChat();
  };
}

/**
 * Generic aliases — the bridge is not colibrì-specific; colibrì is just
 * the reference OpenAI-SSE-text upstream.
 */
export const createOpenAiTextBridge = createColibriBridge;
export const streamOpenAiText = streamColibri;

/**
 * POST to colibrì's OpenAI gateway with `stream:true`, parse the JSON-SSE
 * delta stream, accumulate `content` (answer) and `reasoning_content`
 * (thinking) separately. `onDelta` fires on each answer-content update
 * for progressive UIs. Resolves with the full answer once `[DONE]`
 * arrives (or the body ends).
 */
export async function streamColibri(opts: {
  endpoint: string;
  modelId: string;
  systemPrompt?: string;
  args: Readonly<Record<string, unknown>>;
  defaults?: ColibriBridgeOptions['defaults'];
  onDelta?: (partial: ColibriAnswer) => void;
  /** Abort if no byte arrives for this long (ms). Default 120_000. */
  idleTimeoutMs?: number;
}): Promise<ColibriAnswer> {
  const { endpoint, modelId, systemPrompt, args, defaults, onDelta } = opts;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 120_000;
  const user = args.user as string;
  const sys = (args.system as string | undefined) ?? systemPrompt;

  const messages: Array<{ role: string; content: string }> = [];
  if (sys) messages.push({ role: 'system', content: sys });
  messages.push({ role: 'user', content: user });

  const body: Record<string, unknown> = {
    model: modelId,
    messages,
    stream: true,
    max_tokens: (args.max_tokens as number | undefined) ?? defaults?.max_tokens,
    temperature: (args.temperature as number | undefined) ?? defaults?.temperature,
    top_p: (args.top_p as number | undefined) ?? defaults?.top_p,
  };

  // Inactivity guard: an AbortController tripped by a timer that every
  // received chunk resets. Distinguishes "slow deep model" (fine — a
  // token every few seconds keeps resetting it) from "hung upstream".
  const ac = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let abortedForIdle = false;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      abortedForIdle = true;
      ac.abort();
    }, idleTimeoutMs);
  };
  armIdle();

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } catch (err) {
    if (idleTimer) clearTimeout(idleTimer);
    if (abortedForIdle) throw new Error(`colibrì gateway idle >${idleTimeoutMs}ms before response`);
    throw err;
  }
  if (!res.ok || !res.body) {
    if (idleTimer) clearTimeout(idleTimer);
    const detail = await res.text().catch(() => '');
    throw new Error(`colibrì gateway ${res.status} ${res.statusText}${detail ? ` — ${detail.slice(0, 200)}` : ''}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';
  const answer: ColibriAnswer = { text: '', reasoning: '', tokens: 0, model: modelId };

  try {
   for (;;) {
    let value: Uint8Array | undefined;
    let done: boolean;
    try {
      ({ value, done } = await reader.read());
    } catch (err) {
      // Idle-abort surfaces here as an AbortError. Return what we have
      // rather than throwing if we already produced content.
      if (abortedForIdle) {
        answer.finish_reason ??= 'idle_timeout';
        if (answer.text || answer.reasoning) return answer;
        throw new Error(`colibrì gateway idle >${idleTimeoutMs}ms (no output)`);
      }
      throw err;
    }
    if (value) {
      armIdle();
      sseBuf += decoder.decode(value, { stream: true });
      // SSE events are separated by a blank line; each event is one or
      // more `data:` lines. colibrì emits one JSON object per `data:`.
      let nl: number;
      while ((nl = sseBuf.indexOf('\n')) >= 0) {
        const line = sseBuf.slice(0, nl).replace(/\r$/, '');
        sseBuf = sseBuf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') return answer;
        let obj: unknown;
        try {
          obj = JSON.parse(payload);
        } catch {
          continue; // partial/non-JSON keepalive
        }
        const choice = (obj as { choices?: Array<{ delta?: Record<string, unknown>; finish_reason?: string | null }> })
          .choices?.[0];
        if (!choice) continue;
        const delta = choice.delta ?? {};
        if (typeof delta.content === 'string' && delta.content) {
          answer.text += delta.content;
          answer.tokens += 1;
          onDelta?.(answer);
        }
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          answer.reasoning += delta.reasoning_content;
        }
        if (choice.finish_reason) answer.finish_reason = choice.finish_reason;
      }
    }
    if (done) break;
   }
   return answer;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }
}
