import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createNativeBridge } from '../src/native.mjs';
const fixture = fileURLToPath(new URL('../fixtures/cli-channel-error.mjs', import.meta.url));
const auth = { type: 'oauth', uid: 'channel-fixture', access: 'fixture', domain: 'www.workbuddy.cn' };

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'wb-channel-error-'));
  const bridge = createNativeBridge('workbuddy', { cli: () => fixture, stateRoot: root });
  t.after(async () => { await bridge.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const ask = (content, wire = 'chat', stream = false) => bridge(`http://fixture.invalid/v1/${wire === 'chat' ? 'chat/completions' : 'messages'}`, {
    headers: { 'x-magpie-workbuddy-session': 'channel' },
    body: JSON.stringify({ model: 'minimax-m4', messages: [{ role: 'user', content }], stream })
  }, auth);
  return { bridge, ask };
}

for (const shape of ['structured', 'string']) for (const wire of ['chat', 'messages'])
  test(`${wire} preserves ${shape} channel rejection as nonretryable HTTP 400`, async (t) => {
    const { ask, bridge } = await setup(t);
    const response = await ask(shape, wire);
    const payload = await response.json();
    assert.equal(response.status, 400);
    assert.equal(payload.error.code, 'upstream_channel_rejected');
    assert.equal(payload.error.upstream_code, 11128);
    assert.equal(payload.error.retryable, false);
    assert.match(payload.error.message, /Illegal API invocation from an unapproved channel/);
    assert.match(payload.error.message, /11128/);
    await bridge.close();
    const inspection = await bridge.inspect({ auth, sessionId: 'channel' });
    assert.equal(inspection.outcomes.failed.nativeEvidence.upstreamCode, 11128);
    assert.equal(inspection.outcomes.failed.nativeEvidence.retryable, false);
  });

for (const wire of ['chat', 'messages']) test(`${wire} streaming errors preserve explicit no-retry evidence`, async (t) => {
  const { ask } = await setup(t);
  const response = await ask('string', wire, true);
  const stream = await response.text();
  const event = stream.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)))
    .find((record) => record.type === 'error');
  assert.equal(event.error.code, 'upstream_channel_rejected');
  assert.equal(event.error.upstream_code, 11128);
  assert.equal(event.error.retryable, false);
});

for (const [input, status, code] of [
  ['stale-rate', 429, 'upstream_rate_limit'], ['stale-auth', 401, 'native_auth_failed'],
  ['unrelated', 502, 'native_turn_failed'], ['eof', 502, 'native_turn_failed']
]) test(`${input} does not become a current terminal channel rejection`, async (t) => {
  const { ask } = await setup(t);
  const response = await ask(input);
  const payload = await response.json();
  assert.equal(response.status, status);
  assert.equal(payload.error.code, code);
  assert.equal(payload.error.upstream_code, undefined);
});

test('stale channel stderr cannot turn a successful terminal result into failure', async (t) => {
  const { ask } = await setup(t);
  const response = await ask('stale-success');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, 'OK');
});

for (const input of ['validation', 'unknown']) test(`${input} 11128 does not invent an upstream channel accusation`, async (t) => {
  const { ask } = await setup(t);
  const response = await ask(input);
  const payload = await response.json();
  assert.equal(response.status, 400);
  assert.equal(payload.error.code, 'upstream_request_rejected');
  assert.equal(payload.error.upstream_code, 11128);
  assert.equal(payload.error.retryable, false);
  assert.doesNotMatch(payload.error.message, /unapproved channel/i);
  if (input === 'validation') assert.match(payload.error.message, /first message is not system prompt/);
  else assert.match(payload.error.message, /No rejection reason was provided/);
});
