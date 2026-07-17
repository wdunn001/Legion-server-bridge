// Deterministic validation of streamColibri's OpenAI-SSE parser, using
// an in-process mock gateway. Proves: content/reasoning separation,
// token counting, [DONE] termination, onDelta cadence, and the
// idle-timeout path — without depending on a real model.
import http from 'node:http';
import { streamColibri } from '../dist/colibri.js';

function sse(lines) {
  return lines.map((o) => (o === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(o)}\n\n`)).join('');
}
const chunk = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { (cond ? pass++ : fail++); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`); };

// ── Test 1: normal reasoning+answer stream ─────────────────────────────
const server = http.createServer((req, res) => {
  let bodyRaw = '';
  req.on('data', (d) => (bodyRaw += d));
  req.on('end', async () => {
    const url = req.url ?? '';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (url.includes('hang')) {
      // Emit one reasoning token then go silent forever → idle timeout.
      res.write(sse([chunk({ role: 'assistant', content: '' })]));
      res.write(sse([chunk({ reasoning_content: 'thinking' })]));
      // never end
      return;
    }
    // Interleave reasoning then answer, GLM-5.2 style, then finish + DONE.
    res.write(sse([chunk({ role: 'assistant', content: '' })]));
    res.write(sse([chunk({ reasoning_content: 'Let me ' })]));
    res.write(sse([chunk({ reasoning_content: 'think.' })]));
    for (const w of ['Hello', ' there', '!']) {
      await new Promise((r) => setTimeout(r, 20));
      res.write(sse([chunk({ content: w })]));
    }
    res.write(sse([chunk({}, 'stop')]));
    res.write(sse(['[DONE]']));
    res.end();
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

let deltaTexts = [];
const ans = await streamColibri({
  endpoint: `${base}/v1/chat/completions`,
  modelId: 'mock',
  args: { user: 'hi', max_tokens: 8 },
  onDelta: (a) => deltaTexts.push(a.text),
});
ok('answer text assembled', ans.text === 'Hello there!', JSON.stringify(ans.text));
ok('reasoning separated from answer', ans.reasoning === 'Let me think.', JSON.stringify(ans.reasoning));
ok('reasoning NOT in answer text', !ans.text.includes('think'));
ok('token count = content deltas', ans.tokens === 3, `tokens=${ans.tokens}`);
ok('finish_reason captured', ans.finish_reason === 'stop', ans.finish_reason);
ok('onDelta fired per content token', deltaTexts.length === 3, `deltas=${deltaTexts.length}`);
ok('onDelta is cumulative', deltaTexts[deltaTexts.length - 1] === 'Hello there!');

// ── Test 2: idle timeout returns partial reasoning, does not hang ──────
const t0 = Date.now();
let idleResult;
try {
  idleResult = await streamColibri({
    endpoint: `${base}/hang`,
    modelId: 'mock',
    args: { user: 'hi' },
    idleTimeoutMs: 400,
  });
} catch (e) {
  idleResult = { error: String(e) };
}
const idleMs = Date.now() - t0;
ok('idle timeout fired promptly', idleMs >= 350 && idleMs < 2500, `${idleMs}ms`);
ok('idle returns partial reasoning (no hang)', idleResult.finish_reason === 'idle_timeout' && idleResult.reasoning === 'thinking', JSON.stringify(idleResult));

server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
