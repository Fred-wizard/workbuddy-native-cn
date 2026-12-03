import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSessionStore } from '../src/session-store.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'wb-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return { root, store: createSessionStore(root) };
}
const operation = () => ({
  version: 1,
  id: randomUUID(),
  sessionId: randomUUID(),
  phase: 'submitting',
  receipts: []
});
test('inspection of a missing chat is read-only', async (t) => {
  const { root, store } = await setup(t);
  assert.equal((await store.inspect('chat')).phase, 'absent');
  assert.deepEqual(await readdir(root), []);
});
test('independent receipts preserve exact content and reject conflicting retransmission', async (t) => {
  const { store } = await setup(t);
  const handle = await store.open('chat');
  const op = operation();
  await handle.reserve(op);
  await handle.offer(op, [{ id: 'call-one', name: 'read_marker', args: { path: 'a' } }]);
  op.phase = 'awaiting_tools';
  op.tools = ['call-one'];
  await handle.record(op);
  const result = {
    id: 'call-one',
    content: [{ type: 'text', text: '  meaningful whitespace\n' }],
    isError: false
  };
  await handle.acceptResults(op, [result]);
  await handle.acceptResults(op, [result]);
  await assert.rejects(
    handle.acceptResults(op, [{ ...result, content: [{ type: 'text', text: 'changed' }] }]),
    { code: 'tool_result_conflict' }
  );
  const inspected = await store.inspect('chat', { includeResults: true });
  assert.deepEqual(inspected.receipts[0].result, result);
  assert.equal(inspected.receipts[0].nativeAcknowledgedAt, null);
});
test('conditional recovery requires the inspected operation and generation', async (t) => {
  const { store } = await setup(t);
  const h = await store.open('chat');
  const op = operation();
  await h.reserve(op);
  await assert.rejects(
    store.reconcile('chat', { operationId: op.id, generation: 'wrong', action: 'settle' }),
    { code: 'recovery_conflict' }
  );
  assert.equal((await store.inspect('chat')).operation.id, op.id);
});
test('a retired writer cannot update a later generation even with reused operation IDs', async (t) => {
  const { store } = await setup(t);
  const first = await store.open('chat'),
    old = operation();
  await first.reserve(old);
  await first.retire(old);
  assert.equal(await first.release(old), true);
  const next = await store.open('chat'),
    fresh = { ...old };
  await next.reserve(fresh);
  assert.notEqual(fresh.generation, old.generation);
  await assert.rejects(first.record({ ...old, phase: 'cli_finished' }), {
    code: 'stale_generation'
  });
  assert.equal((await store.inspect('chat')).operation.generation, fresh.generation);
});
test('an invalid transition or active configuration change cannot update the round', async (t) => {
  const { store } = await setup(t);
  const handle = await store.open('chat'),
    op = { ...operation(), configuration: { model: 'a' } };
  await handle.reserve(op);
  await assert.rejects(handle.record({ ...op, phase: 'not-a-state' }), {
    code: 'invalid_round_transition'
  });
  await assert.rejects(handle.record({ ...op, configuration: { model: 'b' } }), {
    code: 'round_configuration_conflict'
  });
  assert.deepEqual((await store.inspect('chat')).operation.configuration, { model: 'a' });
});

test('a completed assistant archive is not a proved round terminal', async (t) => {
  const { root, store } = await setup(t),
    h = await store.open('chat');
  const op = { ...operation(), nativeRequestId: 'native-request' };
  await h.reserve(op);
  await mkdir(join(root, 'chat', 'profile', 'projects', 'fixture'), { recursive: true });
  await writeFile(
    join(root, 'chat', 'profile', 'projects', 'fixture', op.sessionId + '.jsonl'),
    JSON.stringify({
      type: 'message',
      role: 'assistant',
      status: 'completed',
      providerData: { conversationRequestId: 'native-request' },
      content: [{ type: 'output_text', text: 'An intermediate assistant message' }]
    }) + '\n'
  );
  await h.retire(op);
  const inspection = await store.inspect('chat');
  assert.equal(inspection.native.status, 'assistant_recorded');
  assert.equal(inspection.native.terminalStatus, 'unknown');
  await assert.rejects(
    store.reconcile('chat', { operationId: op.id, generation: op.generation, action: 'settle' }),
    { code: 'recovery_evidence_missing' }
  );
  assert.equal((await store.inspect('chat')).operation.id, op.id);
});
