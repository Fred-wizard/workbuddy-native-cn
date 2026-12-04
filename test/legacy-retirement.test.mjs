import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionStore, digest } from '../src/session-store.mjs';
import { createNativeBridge } from '../src/native.mjs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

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
    await assert.rejects(store.reconcile('chat', { ...request, evidence: { ...request.evidence, sourceDigest: 'b'.repeat(64) } }),
      { code: 'recovery_conflict' });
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

test('the legacy compatibility entry cannot retire a schema-v2 round or ignore changed original arguments', async (t) => {
  const { store, request, file, operation, dir } = await setup(t);
  await writeFile(file, JSON.stringify({ ...operation, schemaVersion: 2 }));
  await assert.rejects(store.reconcile('chat', { ...request, generation: 'legacy-' + digest({ ...operation, schemaVersion: 2 }) }),
    { code: 'recovery_evidence_missing' });
  await writeFile(file, JSON.stringify(operation));
  await mkdir(join(dir, 'receipts'));
  await writeFile(join(dir, 'receipts', digest('old-call') + '.json'), JSON.stringify({ id: 'old-call',
    inputDigest: digest({ name: 'read_marker', args: { path: 'other' } }) }));
  await assert.rejects(store.reconcile('chat', request), { code: 'tool_input_conflict' });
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

for (const site of ['workbuddy', 'workbuddy-ai']) test(`${site} opens a fresh generation with retired results only as history`, async (t) => {
  const { root, dir, file, operation, evidence } = await setup(t);
  const auth = { type: 'oauth', uid: 'legacy-owner', access: 'fixture',
    domain: site === 'workbuddy' ? 'www.workbuddy.cn' : 'www.workbuddy.ai' };
  const scope = 'legacy-chat';
  const key = createHash('sha256').update(JSON.stringify([site, auth.uid, auth.domain, auth.enterpriseId, scope])).digest('hex');
  const nativeDir = join(root, key);
  await mkdir(nativeDir);
  await writeFile(join(nativeDir, 'failed.json'), await readFile(file));
  const store = createSessionStore(root);
  const request = { action: 'retire-unknown', operationId: operation.id, generation: 'legacy-' + digest(operation), evidence };
  await store.reconcile(key, request);
  const trace = [];
  const bridge = createNativeBridge(site, { stateRoot: root, trace: (event) => trace.push(event),
    cli: () => fileURLToPath(new URL('../fixtures/cli-tool-round.mjs', import.meta.url)) });
  t.after(() => bridge.close());
  await assert.rejects(bridge.reconcile({ auth, sessionId: scope, ...request }), { code: 'local_recovery_required' });
  const messages = [{ role: 'user', content: 'Old request' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'old-call', type: 'function',
      function: { name: 'read_marker', arguments: '{"path":"old"}' } }] },
    { role: 'tool', tool_call_id: 'old-call', content: result.content },
    { role: 'user', content: 'New ordinary turn' }];
  const response = await bridge('http://fixture.invalid/v1/chat/completions', {
    headers: { 'x-magpie-workbuddy-session': scope }, body: JSON.stringify({ model: 'new_model',
      tools: [{ type: 'function', function: { name: 'read_marker' } }], messages,
      max_tokens: 512, reasoning_effort: 'low' })
  }, auth);
  const output = JSON.parse((await response.json()).choices[0].message.content);
  assert.equal(output.model, 'new_model');
  assert.equal(output.maxTokens, '512');
  assert.notEqual(output.nativeId, operation.sessionId);
  assert.equal(trace.filter((e) => e.event === 'tool_call_exposed').length, 0);
  assert.equal(trace.filter((e) => e.event === 'cli_input_written').length, 1);
  assert.equal((await bridge.inspect({ auth, sessionId: scope })).retiredRounds[0].nativeOutcome, 'unknown');
  await bridge.close();
  const retired = await store.inspect(key);
  assert.equal(retired.retiredRounds[0].calls[0].result, undefined);
  await assert.rejects(store.checkResults(key, [{ id: 'old-call', content: [{ type: 'text', text: 'changed' }] }]),
    { code: 'tool_result_conflict' });
});

for (const source of ['history', 'retired']) test(`retirement checks conflicting ${source} result evidence before committing`, async (t) => {
  const { store, request, dir, file, operation } = await setup(t);
  if (source === 'history') {
    await mkdir(join(dir, 'history-receipts'));
    await writeFile(join(dir, 'history-receipts', digest('old-call') + '.json'), JSON.stringify({ id: 'old-call',
      resultDigest: digest({ id: 'old-call', content: [{ type: 'text', text: 'different' }], isError: false }) }));
  } else {
    await store.reconcile('chat', request);
    const changed = { ...operation, id: 'another-old-operation' };
    await writeFile(file, JSON.stringify(changed));
    request.operationId = changed.id;
    request.generation = 'legacy-' + digest(changed);
    request.evidence.calls[0].result = { content: [{ type: 'text', text: 'different' }], isError: false };
  }
  await assert.rejects(store.reconcile('chat', request), { code: 'tool_result_conflict' });
  const commits = (await readdir(join(dir, 'retired-rounds')).catch(() => []));
  assert.equal(commits.filter((name) => name.endsWith('.commit.json')).length, source === 'history' ? 0 : 1);
});

for (const damage of ['commit-mismatch', 'archive-missing']) test(`committed retirement with ${damage} is held without rewriting evidence`, async (t) => {
  let stopped = false;
  const { store, request, dir, file } = await setup(t, 'submitting', async (event) => {
    if (event.point === 'retirement_after_commit' && !stopped) { stopped = true; throw Object.assign(Error('injected'), { code: 'EIO' }); }
  });
  await assert.rejects(store.reconcile('chat', request), { code: 'EIO' });
  const folder = join(dir, 'retired-rounds');
  const commitFile = join(folder, (await readdir(folder)).find((name) => name.endsWith('.commit.json')));
  if (damage === 'commit-mismatch') await writeFile(commitFile, JSON.stringify({ archiveDigest: 'f'.repeat(64) }));
  else await unlink(commitFile.replace('.commit.json', '.json'));
  const before = await readFile(commitFile, 'utf8');
  await assert.rejects(store.reconcile('chat', request), { code: 'storage_recovery_required' });
  assert.equal(await readFile(commitFile, 'utf8'), before);
  assert.ok(await readFile(file));
});

test('inspection and replay exclude the checkpoint from before the explicit retirement boundary', async (t) => {
  const { store, request, dir } = await setup(t);
  const checkpoint = { version: 1, operationId: 'previous', sessionId: 'previous-native', receipts: [], responseRef: 'b'.repeat(64) };
  await writeFile(join(dir, 'complete.json'), JSON.stringify(checkpoint));
  await mkdir(join(dir, 'responses'));
  await writeFile(join(dir, 'responses', checkpoint.responseRef + '.json'), JSON.stringify({ model: 'previous-model', reason: 'stop', blocks: [] }));
  await store.reconcile('chat', request);
  const inspected = await store.inspect('chat');
  assert.equal(inspected.checkpoint, null);
  assert.equal(inspected.state, 'retired_outcome_unknown');
  assert.ok(!inspected.supportedActions.includes('replay-completed'));
  assert.equal((await store.open('chat')).checkpoint, null);
  await assert.rejects(store.reconcile('chat', { action: 'replay-completed', operationId: checkpoint.operationId,
    generation: 'legacy-' + digest(checkpoint) }), { code: 'recovery_evidence_missing' });
});
