import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeBridge } from '../src/native.mjs';
const fixture = fileURLToPath(new URL('../fixtures/cli-tool-round.mjs', import.meta.url));
const tools = [
  {
    type: 'function',
    function: { name: 'read_marker', parameters: { type: 'object', properties: {} } }
  }
];

for (const terminal of [false, true])
  test(`nonpersistent quota requires an official terminal frame terminal=${terminal}`, {timeout:12000}, async t => {
    const root=await mkdtemp(join(tmpdir(),'wb-no-uid-quota-')),effects=join(root,'executor.jsonl');
    const bridge=createNativeBridge('workbuddy-ai',{cli:()=>fixture});
    t.after(async()=>{await bridge.close();await rm(root,{recursive:true,force:true,maxRetries:5});});
    const auth={type:'oauth',domain:'www.workbuddy.ai',access:terminal?'fixture':'fixture-quota-eof'};
    const messages=[{role:'user',content:'Call read_marker.'}];
    const ask=credential=>bridge('http://example.invalid/v1/chat/completions',{headers:{'x-magpie-workbuddy-session':'nonpersistent-quota'},body:JSON.stringify({model:'hy4flash-free',messages,tools})},credential);
    const call=(await (await ask(auth)).json()).choices[0].message;
    await appendFile(effects,JSON.stringify({id:call.tool_calls[0].id,effect:'QUOTA_AFTER_TOOL'})+'\n');
    messages.push(call,{role:'tool',tool_call_id:call.tool_calls[0].id,content:'QUOTA_AFTER_TOOL'});
    assert.equal((await (await ask(auth)).json()).error.code,'upstream_quota');
    const before=bridge.stats().cliInputWrites;
    if(terminal){const response=await (await ask({...auth,access:'backup'})).json();assert.equal(response.error,undefined);assert.match(response.choices[0].message.content,/QUOTA_AFTER_TOOL/);}
    else {await assert.rejects(ask({...auth,access:'backup'}),{code:'tool_result_mismatch'});assert.equal(bridge.stats().cliInputWrites,before);}
    assert.equal((await readFile(effects,'utf8')).trim().split('\n').length,1);
  });
test(
  'an explicit quota handoff cannot change an original tool result payload',
  { timeout: 12000 },
  async (t) => {
    const bridge = createNativeBridge('workbuddy-ai', { cli: () => fixture });
    t.after(() => bridge.close());
    const auth = { type: 'oauth', domain: 'www.workbuddy.ai', access: 'fixture' };
    const tools = [
      {
        type: 'function',
        function: { name: 'read_marker', parameters: { type: 'object', properties: {} } }
      }
    ];
    const messages = [{ role: 'user', content: 'Call read_marker.' }];
    const ask = (credential) =>
      bridge(
        'http://example.invalid/v1/chat/completions',
        {
          headers: { 'x-magpie-workbuddy-session': 'same-chat' },
          body: JSON.stringify({ model: 'hy4flash-free', messages, tools })
        },
        credential
      );
    const call = (await (await ask(auth)).json()).choices[0].message;
    messages.push(call, {
      role: 'tool',
      tool_call_id: call.tool_calls[0].id,
      content: 'QUOTA_AFTER_TOOL'
    });
    assert.equal((await (await ask(auth)).json()).error.code, 'upstream_quota');
    messages.at(-1).content = 'DIFFERENT_RESULT';
    await assert.rejects(ask({ ...auth, access: 'explicit-backup' }), {
      code: 'tool_result_conflict'
    });
  }
);

for (const reload of [false, true])
  for (const conflict of [false, true])
    test(
      `persistent handoff reload=${reload} conflict=${conflict}`,
      { timeout: 15000 },
      async (t) => {
        const root = await mkdtemp(join(tmpdir(), 'wb-handoff-')),
          stateRoot = join(root, 'state'),
          effects = join(root, 'effects.jsonl');
        const instances = [];
        const make = () => {
          const b = createNativeBridge('workbuddy-ai', { cli: () => fixture, stateRoot });
          instances.push(b);
          return b;
        };
        t.after(async () => {
          await Promise.all(instances.map((b) => b.close()));
          await rm(root, { recursive: true, force: true, maxRetries: 5 });
        });
        let b = make();
        const source = {
            type: 'oauth',
            uid: 'source',
            domain: 'www.workbuddy.ai',
            access: 'fixture'
          },
          backup = { ...source, uid: 'backup', access: 'backup' };
        const messages = [{ role: 'user', content: 'Call read_marker.' }],
          scope = 'handoff';
        const ask = (credential) =>
          b(
            'http://example.invalid/v1/chat/completions',
            {
              headers: { 'x-magpie-workbuddy-session': scope },
              body: JSON.stringify({ model: 'hy4flash-free', messages, tools })
            },
            credential
          );
        const call = (await (await ask(source)).json()).choices[0].message;
        const id = call.tool_calls[0].id;
        await appendFile(effects, JSON.stringify({ id, effect: 'QUOTA_AFTER_TOOL' }) + '\n');
        messages.push(call, { role: 'tool', tool_call_id: id, content: 'QUOTA_AFTER_TOOL' });
        assert.equal((await (await ask(source)).json()).error.code, 'upstream_quota');
        if (reload) {
          await b.close();
          b = make();
        }
        const before = b.stats().cliInputWrites;
        if (conflict) {
          messages.at(-1).content = 'changed';
          await assert.rejects(ask(backup), { code: 'tool_result_conflict' });
          assert.equal(b.stats().cliInputWrites, before);
        } else {
          const reply = await (await ask(backup)).json();
          assert.equal(reply.error, undefined, JSON.stringify(reply.error));
          assert.match(reply.choices[0].message.content, /QUOTA_AFTER_TOOL/);
          assert.equal(reply.choices[0].message.tool_calls, undefined);
        }
        const foreign = await b.inspect({
          auth: { ...backup, enterpriseId: 'different-tenant' },
          sessionId: scope,
          includeResults: true
        });
        assert.deepEqual(foreign.receipts, []);
        assert.equal((await readFile(effects, 'utf8')).trim().split('\n').length, 1);
      }
    );

for(const reload of [false,true])for(const mode of ['fixture-quota-eof','fixture-rate-after-quota-log'])test(`unconfirmed quota or old quota log cannot authorize a handoff reload=${reload} mode=${mode}`,{timeout:15000},async t=>{
 const root=await mkdtemp(join(tmpdir(),'wb-no-handoff-')),instances=[];const make=()=>{const b=createNativeBridge('workbuddy-ai',{cli:()=>fixture,stateRoot:root});instances.push(b);return b;};
 t.after(async()=>{await Promise.all(instances.map(b=>b.close()));await rm(root,{recursive:true,force:true,maxRetries:5});});
 let b=make();const source={type:'oauth',uid:'source',domain:'www.workbuddy.ai',access:mode},backup={...source,uid:'backup',access:'fixture'},messages=[{role:'user',content:'Call read_marker.'}];
 const ask=a=>b('http://example.invalid/v1/chat/completions',{headers:{'x-magpie-workbuddy-session':'no-handoff'},body:JSON.stringify({model:'hy4flash-free',messages,tools})},a);
 const call=(await (await ask(source)).json()).choices[0].message;messages.push(call,{role:'tool',tool_call_id:call.tool_calls[0].id,content:'Recorded output'});
 const failure=(await (await ask(source)).json()).error;assert.equal(failure.code,mode==='fixture-quota-eof'?'upstream_quota':'upstream_rate_limit');
 if(reload){await b.close();b=make();}const before=b.stats().cliInputWrites;await assert.rejects(ask(backup),{code:'tool_result_mismatch'});assert.equal(b.stats().cliInputWrites,before);
});
