import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNativeBridge } from '../src/native.mjs';
const fixture = fileURLToPath(new URL('../fixtures/cli-tool-round.mjs', import.meta.url));
const auth = {
  type: 'oauth',
  uid: 'interface-owner',
  domain: 'www.workbuddy.ai',
  access: 'fixture'
};
const tools = [
  {
    type: 'function',
    function: { name: 'read_marker', parameters: { type: 'object', properties: {} } }
  }
];
test('header inspection does not create chat state or invoke CLI generation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-inspect-'));
  let launches = 0;
  const b = createNativeBridge('workbuddy-ai', {
    cli: () => {
      launches++;
      return fixture;
    },
    stateRoot: root
  });
  t.after(async () => {
    b.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const response = await b(
    'http://example.invalid/v1/chat/completions',
    { headers: { 'x-magpie-workbuddy-session': 'missing', 'x-workbuddy-recovery': 'inspect' } },
    auth
  );
  assert.equal((await response.json()).phase, 'absent');
  assert.deepEqual(await readdir(root), []);
  assert.equal(launches, 0);
  assert.equal(b.stats().cliInputWrites, 0);
});
test(
  'recovery body cannot override the trusted account or chat identity',
  { timeout: 12000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-recovery-auth-'));
    const b = createNativeBridge('workbuddy-ai', { cli: () => fixture, stateRoot: root });
    t.after(async () => {
      b.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const identity = { auth, sessionId: 'owned' };
    const response = await b(
      'http://example.invalid/v1/chat/completions',
      {
        headers: { 'x-magpie-workbuddy-session': 'owned' },
        body: JSON.stringify({
          model: 'hy4flash-free',
          messages: [{ role: 'user', content: 'Call read_marker.' }],
          tools
        })
      },
      auth
    );
    const call = (await response.json()).choices[0].message;
    b.close();
    const snapshot = await b.inspect(identity);
    const foreign = { ...auth, uid: 'other-account' };
    await assert.rejects(
      b(
        'http://example.invalid/v1/chat/completions',
        {
          headers: { 'x-magpie-workbuddy-session': 'foreign', 'x-workbuddy-recovery': 'reconcile' },
          body: JSON.stringify({
            recovery: {
              ...identity,
              operationId: snapshot.operation.id,
              generation: snapshot.operation.generation,
              action: 'use-recorded-results',
              results: [
                {
                  id: call.tool_calls[0].id,
                  content: [{ type: 'text', text: 'done' }],
                  isError: false
                }
              ]
            }
          })
        },
        foreign
      ),
      { code: 'recovery_conflict' }
    );
    assert.equal((await b.inspect(identity)).operation.id, snapshot.operation.id);
  }
);
test(
  'recorded result and original call are enough after full old history is removed',
  { timeout: 15000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-minimal-recovery-'));
    const bridges = [];
    const make = () => {
      const b = createNativeBridge('workbuddy-ai', { cli: () => fixture, stateRoot: root });
      bridges.push(b);
      return b;
    };
    t.after(async () => {
      bridges.forEach((b) => b.close());
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const identity = { auth, sessionId: 'trimmed' };
    const request = (b, messages) =>
      b(
        'http://example.invalid/v1/chat/completions',
        {
          headers: { 'x-magpie-workbuddy-session': identity.sessionId },
          body: JSON.stringify({ model: 'hy4flash-free', messages, tools })
        },
        auth
      );
    const first = make();
    const original = (
      await (await request(first, [{ role: 'user', content: 'Call read_marker.' }])).json()
    ).choices[0].message;
    await first.close();
    const next = make(),
      inspection = await next.inspect(identity);
    const recovered = await next.reconcile({
      ...identity,
      operationId: inspection.operation.id,
      generation: inspection.operation.generation,
      action: 'use-recorded-results',
      results: [
        {
          id: original.tool_calls[0].id,
          content: [{ type: 'text', text: 'CONFIRMED_EXTERNAL_RESULT' }],
          isError: false
        }
      ]
    });
    assert.ok(recovered.replayContext.chat);
    const messages = [
      { role: 'user', content: 'Only a compact summary remains.' },
      ...recovered.replayContext.chat,
      { role: 'user', content: 'Continue.' }
    ];
    const changed = structuredClone(messages);
    changed[1].tool_calls[0].function.arguments = '{"changed":true}';
    await assert.rejects(request(next, changed), { code: 'tool_input_conflict' });
    const answer = await (await request(next, messages)).json();
    assert.equal(answer.error, undefined, JSON.stringify(answer.error));
    assert.match(answer.choices[0].message.content, /CONFIRMED_EXTERNAL_RESULT/);
    assert.equal(answer.choices[0].message.tool_calls, undefined);
  }
);

test(
  'completed output replay preserves reasoning and known usage without another CLI input',
  { timeout: 12000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-output-replay-'));
    const b = createNativeBridge('workbuddy-ai', { cli: () => fixture, stateRoot: root });
    t.after(async () => {
      b.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    await b(
      'http://example.invalid/v1/chat/completions',
      {
        headers: { 'x-magpie-workbuddy-session': 'replay' },
        body: JSON.stringify({
          model: 'hy4flash-free',
          messages: [{ role: 'user', content: 'Complete without tools.' }],
          tools
        })
      },
      auth
    );
    const identity = { auth, sessionId: 'replay' },
      inspection = await b.inspect(identity),
      before = b.stats().cliInputWrites;
    const restored = await b.reconcile({
      ...identity,
      operationId: inspection.checkpoint.operationId,
      generation: inspection.checkpoint.generation,
      action: 'replay-completed'
    });
    assert.ok(
      restored.response.blocks.some(
        (block) => block.type === 'thinking' && block.thinking === 'Fixture reasoning'
      )
    );
    assert.equal(restored.response.usage.output_tokens, 10);
    assert.equal(b.stats().cliInputWrites, before);
  }
);

test('the same running bridge can continue after conditional reconciliation of a failed tool round',{timeout:15000},async t=>{
 const root=await mkdtemp(join(tmpdir(),'wb-same-host-recovery-'));const b=createNativeBridge('workbuddy-ai',{cli:()=>fixture,stateRoot:root});
 t.after(async()=>{await b.close();await rm(root,{recursive:true,force:true,maxRetries:5});});
 const identity={auth,sessionId:'same-host'},messages=[{role:'user',content:'Call read_marker.'}];
 const ask=()=>b('http://example.invalid/v1/chat/completions',{headers:{'x-magpie-workbuddy-session':identity.sessionId},body:JSON.stringify({model:'hy4flash-free',messages,tools})},auth);
 const call=(await (await ask()).json()).choices[0].message;messages.push(call,{role:'tool',tool_call_id:call.tool_calls[0].id,content:'QUOTA_AFTER_TOOL'});
 assert.equal((await (await ask()).json()).error.code,'upstream_quota');const inspected=await b.inspect(identity);
 await b.reconcile({...identity,operationId:inspected.operation.id,generation:inspected.operation.generation,action:'use-recorded-results'});
 const recovered=await (await ask()).json();assert.equal(recovered.error,undefined,JSON.stringify(recovered.error));assert.match(recovered.choices[0].message.content,/QUOTA_AFTER_TOOL/);assert.equal(recovered.choices[0].message.tool_calls,undefined);
});
