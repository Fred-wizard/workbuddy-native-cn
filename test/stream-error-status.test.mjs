import assert from 'node:assert/strict';
import test from 'node:test';
import { packResponse, parseRequest } from '../src/wire.mjs';
import { BridgeError } from '../src/native.mjs';

const request = (wire, stream = true) => parseRequest(`http://fixture.invalid/v1/${wire === 'chat' ? 'chat/completions' : 'messages'}`,
  JSON.stringify({ model: 'fixture', messages: [{ role: 'user', content: 'fixture' }], stream }));
// Consumer contract observed in Magpie's message-only pi adapter.
function statusOf(response, message) {
  if (response?.status >= 400) return response.status;
  if (/prompt is too long|context (length|window)|too many tokens|maximum context/i.test(message)) return 400;
  const match = /\b(4\d\d|5\d\d)\b/.exec(message);
  if (match) return Number(match[1]);
  if (/not configured|no api key|unauthori[sz]ed|sign in|log ?in again|invalid_grant/i.test(message)) return 401;
  if (/quota|rate.?limit|too many requests|usage limit/i.test(message)) return 429;
  return 502;
}
const events = (text) => text.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
  .map((line) => JSON.parse(line.slice(6)));

for (const wire of ['chat', 'messages']) for (const status of [400, 401, 403, 429, 503])
  test(`${wire} terminal ${status} survives a message-only stream consumer`, async () => {
    const packed = packResponse(request(wire), () => {});
    const error = new BridgeError(status, 'fixture_error', 'The current upstream request failed.',
      status === 400 ? { upstreamCode: 11128, retryable: false } : {});
    packed.error(error);
    const response = packed.response;
    assert.equal(response.status, 200);
    const terminal = events(await response.text()).find((event) => event.type === 'error');
    assert.equal(statusOf(response, terminal.error.message), status);
    assert.equal(terminal.error.status, status);
    assert.equal(terminal.error.status_code, status);
    assert.match(terminal.error.message, new RegExp(`^HTTP ${status}:`));
    assert.equal(terminal.error.code, 'fixture_error');
    if (status === 400) {
      assert.equal(terminal.error.retryable, false);
      assert.equal(terminal.error.upstream_code, 11128);
    }
  });

for (const wire of ['chat', 'messages']) test(`${wire} message-only retry loop stops after one confirmed 400`, async () => {
  let attempts = 0;
  for (; attempts < 5;) {
    attempts++;
    const packed = packResponse(request(wire), () => {});
    packed.error(new BridgeError(400, 'upstream_request_rejected', 'WorkBuddy rejected this request (upstream 11128). This request is not retryable.',
      { upstreamCode: 11128, retryable: false }));
    const terminal = events(await packed.response.text()).find((event) => event.type === 'error');
    const status = statusOf(packed.response, terminal.error.message);
    if (![429, 500, 502, 503, 504].includes(status)) break;
  }
  assert.equal(attempts, 1);
});

for (const status of [400, 401, 403, 429, 503]) test(`nonstream ${status} keeps its exact HTTP status`, async () => {
  const packed = packResponse(request('chat', false), () => {});
  packed.error(new BridgeError(status, 'fixture_error', 'Original reason'));
  const response = await packed.response;
  assert.equal(response.status, status);
  assert.equal((await response.json()).error.message, 'Original reason');
});

for (const wire of ['chat', 'messages']) test(`${wire} partial reasoning, text and tool output survive a later stream error`, async () => {
  const packed = packResponse(request(wire), () => {});
  packed.delta('thinking', 'Thought evidence');
  packed.delta('text', 'Partial answer');
  packed.tool({ id: 'original-call', name: 'read_marker', args: { path: 'fixture' } });
  packed.error(new BridgeError(503, 'fixture_error', 'Upstream ended'));
  const text = await packed.response.text();
  assert.match(text, /Thought evidence/);
  assert.match(text, /Partial answer/);
  assert.match(text, /original-call/);
  assert.match(text, /read_marker/);
  assert.equal(events(text).at(-1).error.status, 503);
});

test('stream cancellation still invokes the original cancellation callback once', async () => {
  let cancellations = 0;
  const packed = packResponse(request('chat'), () => { cancellations++; });
  await packed.response.body.cancel();
  assert.equal(cancellations, 1);
});
