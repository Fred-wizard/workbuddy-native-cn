import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionStore, digest } from '../src/session-store.mjs';

const result = { content: [{ type: 'text', text: 'already executed' }], isError: false };
async function setup(t, phase = 'recovered_completed_tools', fault) {
  const root = await mkdtemp(join(tmpdir(), 'wb-legacy-retire-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(root, 'chat');
  await mkdir(dir);
  const operation = { version: 1, id: 'old-operation', sessionId: 'old-native', phase,
    receipts: [], ...(phase === 'recovered_completed_tools' ? { tools: ['old-call'] } : {}) };
  const file = join(dir, phase === 'submitting' ? 'pending.json' : 'failed.json');
  await writeFile(file, JSON.stringify(operation));
  const evidence = { operatorConfirmed: true, writerRetired: true, sourceDigest: 'a'.repeat(64),
    calls: operation.tools ? [{ id: 'old-call', name: 'read_marker', args: { path: 'old' }, result }] : [],
    jobIds: ['job-old'] };
  const request = { action: 'retire-unknown', operationId: operation.id,
    generation: 'legacy-' + digest(operation), evidence };
  return { root, dir, file, operation, evidence, request, store: createSessionStore(root, { fault }) };
}

for (const phase of ['submitting', 'recovered_completed_tools']) {
  test(`explicit legacy retirement archives ${phase} uncertainty and preserves a newer round`, async (t) => {
    const { store, request, operation } = await setup(t, phase);
    const retired = await store.reconcile('chat', request);
    assert.equal(retired.nativeOutcome, 'unknown');
    const inspected = await store.inspect('chat', { includeResults: true });
    assert.equal(inspected.operation, null);
    assert.equal(inspected.recovery, null);
    assert.equal(inspected.retiredRounds[0].operationId, operation.id);
    assert.equal(inspected.retiredRounds[0].nativeOutcome, 'unknown');
    assert.equal(inspected.retiredRounds[0].nativeAcknowledgedAt, null);
    assert.deepEqual(inspected.retiredRounds[0].jobIds, ['job-old']);
    const reopened = await store.open('chat');
    assert.equal(reopened.checkpoint, null);
    assert.equal(reopened.recovery, null);
    const fresh = { version: 1, id: 'fresh', sessionId: 'new-native', phase: 'submitting', receipts: [] };
    await reopened.reserve(fresh);
    assert.equal((await store.reconcile('chat', request)).nativeOutcome, 'unknown');
    assert.equal((await store.inspect('chat')).operation.id, 'fresh');
    await reopened.retire(fresh);
  });
}

test('legacy retirement cannot guess missing results, ignore operator evidence or change an existing result', async (t) => {
  const { store, request, file, operation, dir } = await setup(t);
  for (const evidence of [
    { ...request.evidence, operatorConfirmed: false },
    { ...request.evidence, writerRetired: false },
    { ...request.evidence, sourceDigest: '' },
    { ...request.evidence, calls: [] }
  ]) await assert.rejects(store.reconcile('chat', { ...request, evidence }), { code: 'recovery_evidence_missing' });
  await assert.rejects(store.reconcile('chat', { ...request, generation: 'wrong' }), { code: 'recovery_conflict' });
  await mkdir(join(dir, 'receipts'));
  await writeFile(join(dir, 'receipts', digest('old-call') + '.json'), JSON.stringify({
    id: 'old-call', operationId: operation.id, inputDigest: digest({ name: 'read_marker', args: { path: 'old' } }),
    resultDigest: digest({ id: 'old-call', content: [{ type: 'text', text: 'different' }], isError: false })
  }));
  await assert.rejects(store.reconcile('chat', request), { code: 'tool_result_conflict' });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), operation);
});

for (const point of ['retirement_after_archive', 'retirement_after_commit']) {
  test(`retirement interrupted at ${point} is conditional and repeatable`, async (t) => {
    let stopped = false;
    const { store, request } = await setup(t, 'recovered_completed_tools', async (event) => {
      if (event.point === point && !stopped) { stopped = true; throw Object.assign(Error('injected'), { code: 'EIO' }); }
    });
    await assert.rejects(store.reconcile('chat', request), { code: 'EIO' });
    assert.equal((await store.reconcile('chat', request)).nativeOutcome, 'unknown');
    const inspected = await store.inspect('chat');
    assert.equal(inspected.recovery, null);
    assert.equal(inspected.retiredRounds.length, 1);
  });
}
