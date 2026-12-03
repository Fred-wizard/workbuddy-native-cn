import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, appendFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createNativeBridge } from '../src/native.mjs';
import { createSessionStore } from '../src/session-store.mjs';
import { proof as writeProof } from '../fixtures/proof-output.mjs';

const fixture = fileURLToPath(new URL('../fixtures/cli-tool-round.mjs', import.meta.url));
const marker = {
  type: 'function',
  function: { name: 'read_marker', parameters: { type: 'object', properties: {} } }
};
const result = (id) => ({
  id,
  content: [{ type: 'text', text: 'RECORDED_EFFECT' }],
  isError: false
});

for (const [site, domain, region] of [
  ['workbuddy-ai', 'www.workbuddy.ai', 'public'],
  ['workbuddy', 'www.workbuddy.cn', 'internal']
]) {
  test(
    `${site} long chat, tool, compaction, restart, reconciliation and next-round model change`,
    { timeout: 30000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'wb-continuous-')),
        actions = join(root, 'external-actions.jsonl'),
        state = join(root, 'state');
      const bridges = [];
      const make = (trace) => {
        const b = createNativeBridge(site, { cli: () => fixture, stateRoot: state, trace });
        bridges.push(b);
        return b;
      };
      t.after(async () => {
        bridges.forEach((b) => b.close());
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      });
      const auth = { type: 'oauth', uid: 'scenario-owner', domain, access: 'fixture-scenario' };
      const scope = 'continuous-' + site;
      const ask = (
        b,
        messages,
        { model = 'hy4flash-free', tools = [marker], credential = auth, maxTokens = 512 } = {}
      ) =>
        b(
          'http://example.invalid/v1/chat/completions',
          {
            headers: { 'x-magpie-workbuddy-session': scope },
            body: JSON.stringify({
              model,
              messages,
              tools,
              max_tokens: maxTokens,
              reasoning_effort: 'high'
            }),
            signal: AbortSignal.timeout(20000)
          },
          credential
        );
      const original = make(() => {});
      const history = [];
      for (let i = 0; i < 80; i++)
        history.push({ role: i % 2 ? 'assistant' : 'user', content: 'Historical context ' + i });
      history.push({ role: 'user', content: 'SCENARIO_LONG_HISTORY: call the marker once.' });
      const call = (await (await ask(original, history)).json()).choices[0].message;
      assert.equal(call.tool_calls.length, 1);
      const id = call.tool_calls[0].id;
      await appendFile(actions, JSON.stringify({ id, effect: 'RECORDED_EFFECT' }) + '\n');
      assert.deepEqual(await original.close(),[true]);
      const recovery = make(() => {}),
        identity = { auth, sessionId: scope };
      const before = await recovery.inspect({ ...identity, includeResults: true });
      assert.equal(before.phase, 'awaiting_tools');
      assert.equal(before.receipts[0].nativeAcknowledgedAt, null);
      await assert.rejects(
        recovery.reconcile({
          ...identity,
          operationId: before.operation.id,
          generation: 'wrong',
          action: 'use-recorded-results',
          results: [result(id)]
        }),
        { code: 'recovery_conflict' }
      );
      await recovery.reconcile({
        ...identity,
        operationId: before.operation.id,
        generation: before.operation.generation,
        action: 'use-recorded-results',
        results: [result(id)]
      });
      const compressed = [
        { role: 'user', content: 'Earlier conversation compacted by the client.' },
        call,
        { role: 'tool', tool_call_id: id, content: 'RECORDED_EFFECT' },
        { role: 'user', content: 'Continue using the completed action.' }
      ];
      let interrupted;
      const resumed = make((e) => {
        if (e.event === 'before_checkpoint') interrupted.close();
      });
      interrupted = resumed;
      const lost = await (await ask(resumed, compressed)).json();
      assert.equal(lost.error.code, 'cancelled');
      assert.ok((await resumed.close()).every(value=>value!==false));
      const final = make(() => {});
      const proof = await final.inspect(identity);
      assert.equal(proof.phase, 'cli_finished');
      await final.reconcile({
        ...identity,
        operationId: proof.operation.id,
        generation: proof.operation.generation,
        action: 'settle'
      });
      const completed = await final.inspect(identity);
      const replay = await final.reconcile({
        ...identity,
        operationId: completed.checkpoint.operationId,
        generation: completed.checkpoint.generation,
        action: 'replay-completed'
      });
      const text = replay.response.blocks
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      assert.match(text, /RECORDED_EFFECT/);
      const next = await (
        await ask(
          final,
          [
            ...compressed,
            { role: 'assistant', content: text },
            { role: 'user', content: 'Next user turn.' }
          ],
          {
            model: 'changed-model',
            tools: [{ ...marker, function: { ...marker.function, name: 'new_marker' } }],
            credential: { ...auth, access: 'fixture-refreshed' },
            maxTokens: 1024
          }
        )
      ).json();
      assert.equal(next.error, undefined, JSON.stringify(next.error));
      const answer = JSON.parse(next.choices[0].message.content);
      assert.equal(answer.model, 'changed-model');
      assert.deepEqual(answer.tools, ['new_marker']);
      assert.equal(answer.permissionMode, 'dontAsk');
      assert.equal(answer.builtinTools, '');
      assert.equal(answer.maxTokens, '1024');
      assert.equal(answer.effort, 'high');
      assert.equal(answer.region, region);
      assert.equal((await readFile(actions, 'utf8')).trim().split('\n').length, 1);
      await writeProof('continuous-' + site, {
        scenario: 'long-chat-tool-compaction-reload-reconcile-model-change',
        site,
        status: 'VERIFIED',
        externalActions: (await readFile(actions, 'utf8')).trim().split('\n').map(JSON.parse),
        externalExecutionCount: 1,
        cliInputWrites: bridges.reduce((n, b) => n + b.stats().cliInputWrites, 0),
        toolCallsExposed: bridges.reduce((n, b) => n + b.stats().toolCallsExposed, 0),
        nextFrame: {
          model: answer.model,
          tools: answer.tools,
          effort: answer.effort,
          maxTokens: answer.maxTokens,
          permissionMode: answer.permissionMode,
          region: answer.region
        },
        cliInternalUpstreamRequests: null
      });
      assert.equal(final.stats().cliInternalUpstreamRequests, null);
      assert.equal(final.stats().externalToolExecutions, null);
    }
  );
}

const seeds = process.env.SESSION_TEST_SEED
  ? [Number(process.env.SESSION_TEST_SEED)]
  : [0x12345, 0x7ffff, 0x35a9];
for (const seed of seeds)
  test(`independent receipt model sequence seed ${seed}`, { timeout: 30000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-model-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const store = createSessionStore(root);
    let random = seed >>> 0;
    const next = () => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      return random;
    };
    const expected = new Map();
    const sequence = [];
    for (let round = 0; round < 8; round++) {
      const h = await store.open('chat'),
        op = {
          version: 1,
          id: randomUUID(),
          sessionId: randomUUID(),
          phase: 'submitting',
          receipts: []
        };
      await h.reserve(op);
      const id = 'model-' + round;
      await h.offer(op, [{ id, name: 'read_marker', args: { round } }]);
      op.phase = 'awaiting_tools';
      op.tools = [id];
      await h.record(op);
      const value = 'value ' + next();
      const item = { id, content: [{ type: 'text', text: value }], isError: false };
      expected.set(id, item);
      for (let i = 0; i < 5; i++) {
        const action = next() % 3;
        sequence.push({ round, action });
        if (action === 0) {
          await h.acceptResults(op, [item]);
        } else if (action === 1) {
          await h.acceptResults(op, [item]);
          await assert.rejects(
            h.acceptResults(op, [
              { ...item, content: [{ type: 'text', text: value + ' conflict' }] }
            ]),
            { code: 'tool_result_conflict' }
          );
        } else {
          const snapshot = await store.inspect('chat');
          assert.equal(snapshot.operation.id, op.id);
        }
      }
      await h.acceptResults(op, [item]);
      await h.retire(op);
      const snapshot = await store.inspect('chat');
      await store.reconcile('chat', {
        operationId: op.id,
        generation: snapshot.operation.generation,
        action: 'use-recorded-results'
      });
    }
    const snapshot = await store.inspect('chat', { includeResults: true });
    assert.equal(snapshot.receipts.length, expected.size);
    for (const receipt of snapshot.receipts)
      assert.deepEqual(receipt.result, expected.get(receipt.id));
    assert.equal(sequence.length, 40);
    await writeProof('model-' + seed, {
      scenario: 'independent-receipt-model',
      seed,
      sequence,
      storedResults: snapshot.receipts.length,
      status: 'VERIFIED',
      externalExecutions: null
    });
  });

test(
  'a second storage fault during recovery preserves result evidence and can be retried',
  { timeout: 12000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-compound-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const store = createSessionStore(root),
      h = await store.open('chat'),
      op = {
        version: 1,
        id: randomUUID(),
        sessionId: randomUUID(),
        phase: 'submitting',
        receipts: []
      };
    await h.reserve(op);
    await h.offer(op, [{ id: 'effect', name: 'read', args: {} }]);
    op.phase = 'awaiting_tools';
    op.tools = ['effect'];
    await h.record(op);
    await h.retire(op);
    const command = {
      operationId: op.id,
      generation: op.generation,
      action: 'use-recorded-results',
      results: [result('effect')]
    };
    const failing = createSessionStore(root, {
      fault: async (e) => {
        if (e.point === 'recovery_after_result_recorded')
          throw Object.assign(Error('simulated I/O failure'), { code: 'EIO' });
      }
    });
    await assert.rejects(failing.reconcile('chat', command), { code: 'EIO' });
    const retained = await store.inspect('chat', { includeResults: true });
    assert.equal(retained.operation.id, op.id);
    assert.deepEqual(retained.receipts[0].result, result('effect'));
    await store.reconcile('chat', { ...command, results: undefined });
    assert.equal((await store.inspect('chat')).operation, null);
    await writeProof('compound-recovery', {
      scenario: 'EIO-after-durable-results-before-recovery-commit',
      status: 'VERIFIED',
      resultSurvived: true
    });
  }
);
