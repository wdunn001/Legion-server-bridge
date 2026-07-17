#!/usr/bin/env node
/**
 * legion-bridge — zero-code CLI for hooking a Codec-aware HTTP server
 * (sglang / vLLM / llama.cpp) into an Unstable Legion mesh.
 *
 * Usage:
 *
 *   legion-bridge \
 *     --app-id=unstable-legion-demo-v0 \
 *     --room-id=legion-demo \
 *     --nick=sglang-gw \
 *     --model-id=Qwen/Qwen2.5-7B-Instruct \
 *     --map-id=qwen/qwen2 \
 *     --codec-url=http://localhost:30000
 *
 * All flags can also be set via env vars: `LEGION_APP_ID`,
 * `LEGION_ROOM_ID`, `LEGION_NICK`, `LEGION_MODEL_ID`, `LEGION_MAP_ID`,
 * `LEGION_CODEC_URL`. Flags win over env.
 *
 * The CLI joins the room, advertises the cap with `engine_run`, opts
 * the tool in, and starts proxying. Press Ctrl-C to leave cleanly.
 */
import { joinRoom, selfId, defaultRelayUrls } from '@trystero-p2p/mqtt';
import {
  ToolRegistry,
  registerBuiltinTools,
  mergeRelayUrls,
  defaultTurnConfig,
  type IceServerEntry,
} from '@unstable-legion/core';
import { joinServerMesh } from './peer.js';
import { createCodecHttpBridge } from './bridge.js';
import { createColibriBridge } from './colibri.js';

interface CliConfig {
  appId: string;
  roomId: string;
  nick: string;
  /**
   * Upstream engine:
   *  - 'codec'   — token-id msgpack (Codec-patched sglang/vLLM/llama.cpp)
   *  - 'openai'  — generic OpenAI-SSE text (ollama, vLLM, llama.cpp, LM Studio…)
   *  - 'colibri' — 'openai' preset for colibrì's coli serve (deep_answer)
   */
  engine: 'codec' | 'openai' | 'colibri';
  /** Tool name advertised by the text (openai/colibri) bridge. */
  toolName: string;
  modelId: string;
  mapId: string;
  codecUrl: string;
  systemPrompt: string;
  relayUrlsRaw: string | undefined;
  skills: string[];
  /** Layer-4 authoritative skills — dotted paths this peer executes. */
  authoritative: string[];
  /** Layer-4 delegating zones — DNS-NS-style routing. */
  delegating: string[];
}

function parseFlags(argv: readonly string[]): Partial<CliConfig> {
  const out: Record<string, string> = {};
  for (const arg of argv) {
    const m = arg.match(/^--([a-z][a-z0-9-]*)(?:=(.*))?$/i);
    if (!m) continue;
    const key = m[1]!.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    out[key] = m[2] ?? 'true';
  }
  const skillsRaw = out.skills;
  return {
    ...(out.appId ? { appId: out.appId } : {}),
    ...(out.roomId ? { roomId: out.roomId } : {}),
    ...(out.nick ? { nick: out.nick } : {}),
    ...(out.engine === 'colibri' || out.engine === 'codec' || out.engine === 'openai'
      ? { engine: out.engine }
      : {}),
    ...(out.toolName ? { toolName: out.toolName } : {}),
    ...(out.modelId ? { modelId: out.modelId } : {}),
    ...(out.mapId ? { mapId: out.mapId } : {}),
    // `--colibri-url` is an alias for `--codec-url` when engine=colibri.
    ...(out.codecUrl ? { codecUrl: out.codecUrl } : out.colibriUrl ? { codecUrl: out.colibriUrl } : {}),
    ...(out.systemPrompt ? { systemPrompt: out.systemPrompt } : {}),
    ...(out.relayUrls ? { relayUrlsRaw: out.relayUrls } : {}),
    ...(skillsRaw ? { skills: skillsRaw.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
    ...(out.authoritative
      ? { authoritative: out.authoritative.split(',').map((s) => s.trim()).filter(Boolean) }
      : {}),
    ...(out.delegating
      ? { delegating: out.delegating.split(',').map((s) => s.trim()).filter(Boolean) }
      : {}),
  };
}

function fromEnv(): Partial<CliConfig> {
  const env = process.env;
  return {
    ...(env.LEGION_APP_ID ? { appId: env.LEGION_APP_ID } : {}),
    ...(env.LEGION_ROOM_ID ? { roomId: env.LEGION_ROOM_ID } : {}),
    ...(env.LEGION_NICK ? { nick: env.LEGION_NICK } : {}),
    ...(env.LEGION_ENGINE === 'colibri' || env.LEGION_ENGINE === 'codec' || env.LEGION_ENGINE === 'openai'
      ? { engine: env.LEGION_ENGINE }
      : {}),
    ...(env.LEGION_TOOL_NAME ? { toolName: env.LEGION_TOOL_NAME } : {}),
    ...(env.LEGION_MODEL_ID ? { modelId: env.LEGION_MODEL_ID } : {}),
    ...(env.LEGION_MAP_ID ? { mapId: env.LEGION_MAP_ID } : {}),
    ...(env.LEGION_CODEC_URL
      ? { codecUrl: env.LEGION_CODEC_URL }
      : env.LEGION_COLIBRI_URL
        ? { codecUrl: env.LEGION_COLIBRI_URL }
        : {}),
    ...(env.LEGION_SYSTEM_PROMPT ? { systemPrompt: env.LEGION_SYSTEM_PROMPT } : {}),
    ...(env.LEGION_RELAY_URLS ? { relayUrlsRaw: env.LEGION_RELAY_URLS } : {}),
    ...(env.LEGION_SKILLS ? { skills: env.LEGION_SKILLS.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
    ...(env.LEGION_AUTHORITATIVE
      ? { authoritative: env.LEGION_AUTHORITATIVE.split(',').map((s) => s.trim()).filter(Boolean) }
      : {}),
    ...(env.LEGION_DELEGATING
      ? { delegating: env.LEGION_DELEGATING.split(',').map((s) => s.trim()).filter(Boolean) }
      : {}),
  };
}

function resolveConfig(): CliConfig {
  const args = parseFlags(process.argv.slice(2));
  const env = fromEnv();
  const cfg = {
    appId: args.appId ?? env.appId ?? 'unstable-legion-demo-v0',
    roomId: args.roomId ?? env.roomId ?? 'legion-demo',
    nick: args.nick ?? env.nick ?? `bridge-${selfId.slice(0, 6)}`,
    engine: args.engine ?? env.engine ?? 'codec',
    toolName: args.toolName ?? env.toolName ?? 'deep_answer',
    modelId: args.modelId ?? env.modelId,
    mapId: args.mapId ?? env.mapId,
    codecUrl: args.codecUrl ?? env.codecUrl,
    systemPrompt:
      args.systemPrompt ??
      env.systemPrompt ??
      'Headless mesh bridge — proxies engine_run to a Codec-aware HTTP server.',
    relayUrlsRaw: args.relayUrlsRaw ?? env.relayUrlsRaw,
    skills: args.skills ?? env.skills ?? ['chat', 'agent'],
    authoritative: args.authoritative ?? env.authoritative ?? [],
    delegating: args.delegating ?? env.delegating ?? [],
  };
  const missing: string[] = [];
  if (!cfg.modelId) missing.push('--model-id (or LEGION_MODEL_ID)');
  // colibrì ships text — no tokenizer map needed. Codec needs a map id.
  if (cfg.engine === 'codec' && !cfg.mapId) missing.push('--map-id (or LEGION_MAP_ID)');
  if (!cfg.codecUrl) {
    missing.push(
      cfg.engine === 'codec'
        ? '--codec-url (or LEGION_CODEC_URL)'
        : '--colibri-url / --codec-url (the OpenAI endpoint base, or LEGION_COLIBRI_URL)',
    );
  }
  if (missing.length > 0) {
    console.error('legion-bridge: missing required config:', missing.join(', '));
    process.exit(2);
  }
  return cfg as CliConfig;
}

async function main(): Promise<void> {
  const cfg = resolveConfig();
  // The tool this bridge advertises depends on the upstream engine:
  // codec exposes `engine_run` (token-ids); the text bridge exposes the
  // configurable `toolName` (default `deep_answer`).
  const engineTool = cfg.engine === 'codec' ? 'engine_run' : cfg.toolName;
  const toolNames = [engineTool, 'ping'];
  console.log('[legion-bridge] selfId=%s nick=%s', selfId, cfg.nick);
  console.log('[legion-bridge] engine=%s room=%s model=%s', cfg.engine, cfg.roomId, cfg.modelId);
  console.log('[legion-bridge] %s endpoint=%s', cfg.engine, cfg.codecUrl);

  // Merge default brokers with optional extras, drop the known-flaky.
  const extras = cfg.relayUrlsRaw
    ? cfg.relayUrlsRaw.split(/[\s,]+/).filter(Boolean)
    : [];
  const relayUrls = mergeRelayUrls({
    defaults: defaultRelayUrls,
    extras,
    blockedHosts: ['test.mosquitto.org', 'broker-cn.emqx.io'],
    max: 6,
  });
  console.log('[legion-bridge] relays:', relayUrls);

  // TURN config — necessary when the bridge and a browser peer both
  // sit behind NATs that STUN alone can't traverse (the common case
  // for an external browser reaching a LAN-only sglang box).
  //
  // OFF by default. The bundled OpenRelay free credentials no longer
  // work (their TLS port is ECONNREFUSED) and handing the dead URLs
  // to the WebRTC stack breaks ICE gathering for the LAN case too,
  // even before we get to the WAN case. Opt in by setting:
  //   LEGION_TURN_URLS=turn:your.coturn:3478
  //   LEGION_TURN_USERNAME=...
  //   LEGION_TURN_CREDENTIAL=...
  // and (optionally) LEGION_TURN_USE_DEFAULT=1 to re-enable the
  // bundled OpenRelay entries.
  const turnExtras: IceServerEntry[] = [];
  const turnUrlsRaw = process.env.LEGION_TURN_URLS;
  if (turnUrlsRaw) {
    const urls = turnUrlsRaw.split(/[\s,]+/).filter(Boolean);
    const username = process.env.LEGION_TURN_USERNAME;
    const credential = process.env.LEGION_TURN_CREDENTIAL;
    for (const url of urls) {
      turnExtras.push({
        urls: url,
        ...(username ? { username } : {}),
        ...(credential ? { credential } : {}),
      });
    }
  }
  const useDefaultTurn = process.env.LEGION_TURN_USE_DEFAULT === '1';
  const turnConfig = defaultTurnConfig({
    extras: turnExtras,
    useDefault: useDefaultTurn,
  });
  console.log(
    '[legion-bridge] turn servers:',
    turnConfig.map((e) => (typeof e.urls === 'string' ? e.urls : e.urls.join(','))),
  );

  // Tool registry — Node-side. Opt in to `engine_run` only (and ping
  // for liveness). We don't expose `current_time` or `fetch_text` from
  // a server context — those are operator-supplied client tools.
  const registry = new ToolRegistry();
  registerBuiltinTools(registry);

  // The engine tool (`engine_run` / `deep_answer`) is registered by the
  // bridge below; `ping` is a builtin. `descriptorsFor` reads the current
  // registry, so at first mint only `ping` is present — we re-broadcast
  // the cap after the bridge registers its tool.
  const advertisedTools = registry.descriptorsFor(toolNames);

  const peer = await joinServerMesh({
    // Trystero's JoinRoom has a stricter type than our generic JoinRoomFn;
    // the runtime shape is identical, so cast through unknown.
    joinRoom: joinRoom as unknown as Parameters<typeof joinServerMesh>[0]['joinRoom'],
    selfId,
    trysteroConfig: {
      appId: cfg.appId,
      relayConfig: { urls: relayUrls },
      // Trystero appends `turnConfig` to its default STUN list — see
      // @trystero-p2p/core peer.ts `defaultIceServers.concat(turnConfig ?? [])`.
      turnConfig,
    },
    roomId: cfg.roomId,
    cap: {
      v: 1 as const,
      ts: Date.now(),
      nick: cfg.nick,
      modelId: cfg.modelId,
      available: true,
      skills: cfg.skills,
      systemPromptSummary: cfg.systemPrompt.slice(0, 120),
      tools: advertisedTools, // re-minted after bridge registers below
      ...(cfg.authoritative.length > 0 ? { authoritative: cfg.authoritative } : {}),
      ...(cfg.delegating.length > 0 ? { delegating: cfg.delegating } : {}),
    },
  });

  // Register the engine tool via the matching bridge; updates the
  // registry, then we re-broadcast the cap so peers see the tool.
  const dispose =
    cfg.engine !== 'codec'
      ? createColibriBridge({
          peer,
          registry,
          baseUrl: cfg.codecUrl,
          modelId: cfg.modelId,
          toolName: engineTool,
          defaults: { max_tokens: 512, temperature: 0.7, top_p: 0.9 },
          systemPrompt: cfg.systemPrompt,
        })
      : createCodecHttpBridge({
          peer,
          registry,
          baseUrl: cfg.codecUrl,
          modelId: cfg.modelId,
          defaults: { max_tokens: 512, temperature: 0.7, top_p: 0.95 },
        });

  // Re-broadcast cap with the fully-populated tool list.
  peer.setCap({
    v: 1 as const,
    ts: Date.now(),
    nick: cfg.nick,
    modelId: cfg.modelId,
    available: true,
    skills: cfg.skills,
    systemPromptSummary: cfg.systemPrompt.slice(0, 120),
    tools: registry.descriptorsFor(toolNames),
    ...(cfg.authoritative.length > 0 ? { authoritative: cfg.authoritative } : {}),
    ...(cfg.delegating.length > 0 ? { delegating: cfg.delegating } : {}),
  });

  // Wire `tc` tool-call inbound → dispatch through the registry → echo
  // result back to the asker. mesh-react's useMeshTools does this in
  // browsers; we do it manually here.
  peer.onTool(async (frame, peerId) => {
    if (frame.kind !== 'call') return;
    const result = await registry.dispatch(frame, toolNames);
    await peer.sendTool({ kind: 'result', ...result }, peerId);
  });

  // Graceful shutdown on SIGINT/SIGTERM.
  const shutdown = (sig: string) => {
    console.log(`[legion-bridge] received ${sig}, leaving room…`);
    dispose();
    peer.leave();
    setTimeout(() => process.exit(0), 250);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  console.log(`[legion-bridge] joined room · advertising ${engineTool}. Ctrl-C to leave.`);
}

main().catch((err) => {
  console.error('[legion-bridge] fatal:', err);
  process.exit(1);
});
