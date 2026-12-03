import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {createNativeBridge} from '../src/native.mjs';
import {createSessionStore} from '../src/session-store.mjs';

const fixture=fileURLToPath(new URL('../fixtures/cli-tool-round.mjs',import.meta.url));
const auth={type:'oauth',uid:'failure-account',domain:'www.workbuddy.ai',access:'fixture'};
const tools=[{type:'function',function:{name:'read_marker',description:'Fixture marker',parameters:{type:'object',properties:{}}}}];
const initial={role:'user',content:'Complete without tools.'};

test('completed tool recovery rejects missing, foreign and stale receipts and settles a recorded recovery after restart',async t=>{
  const root=await mkdtemp(join(tmpdir(),'wb-tools-recovered-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const store=await createSessionStore(root).open('chat');
  const operation={version:1,id:randomUUID(),sessionId:randomUUID(),phase:'awaiting_tools',tools:['call_original'],receipts:[]};
  await store.reserve(operation);
  assert.equal(await store.recoverTools(operation,[]),false);
  assert.equal(await store.recoverTools(operation,['call_foreign']),false);
  assert.equal(await store.recoverTools({...operation,id:randomUUID()},['call_original']),false);
  assert.equal(await store.recoverTools(operation,['call_original']),false);
  assert.equal(await store.recoverTools(operation,[{id:'call_original',content:[{type:'text',text:'Verified result'}],isError:false}]),true);
  // Reproduce a crash between the confirmed marker and removal of its pending record.
  await writeFile(join(root,'chat','pending.json'),JSON.stringify(operation));
  assert.equal((await createSessionStore(root).open('chat')).inFlight,null);
  await writeFile(join(root,'chat','pending.json'),JSON.stringify({...operation,id:randomUUID()}));
  assert.ok((await createSessionStore(root).open('chat')).inFlight);
});

async function setup(t,onTrace=()=>{}) {
  const root=await mkdtemp(join(tmpdir(),'wb-terminal-'));
  const bridges=[];
  const make=()=>{
    const bridge=createNativeBridge('workbuddy-ai',{cli:()=>fixture,stateRoot:root,trace:e=>onTrace(e,root)});
    bridges.push(bridge);return bridge;
  };
  t.after(async()=>{bridges.forEach(b=>b.close());await rm(root,{recursive:true,force:true,maxRetries:5});});
  return {root,make,dir:()=>join(root,readdirSync(root)[0])};
}
const ask=(bridge,messages)=>bridge('https://example.invalid/v1/chat/completions',{
  headers:{'x-magpie-workbuddy-session':'terminal-recovery'},
  body:JSON.stringify({model:'hy4flash-free',messages,tools}),
},auth);
const answer=async(bridge,messages)=>{
  const body=await (await ask(bridge,messages)).json();
  assert.equal(body.error,undefined,JSON.stringify(body.error));
  return body.choices[0].message;
};

test('an explicit terminal failure before any tool permits the next request and invalidates its old checkpoint',{timeout:12000},async t=>{
  const {make,dir}=await setup(t);
  const bridge=make();
  const prior=await answer(bridge,[initial]);
  const nativeId=JSON.parse(prior.content).nativeId;
  const failed={role:'user',content:'Fail before tools with 429.'};
  const response=await ask(bridge,[initial,prior,failed]);
  assert.equal((await response.json()).error.code,'upstream_rate_limit');
  const next=await answer(bridge,[initial,prior,failed,{role:'user',content:'Continue after the failed request.'}]);
  assert.notEqual(JSON.parse(next.content).nativeId,nativeId);
  const failure=JSON.parse(await readFile(join(dir(),'failed.json'),'utf8'));
  assert.equal(failure.phase,'failed_before_tools');
  assert.equal(failure.sessionId,nativeId);
  assert.equal(failure.errorCode,'upstream_rate_limit');
  assert.ok(failure.id);
});

test('stderr and process exit without a terminal result do not release an unknown submission',{timeout:12000},async t=>{
  const {make,dir}=await setup(t);
  const response=await ask(make(),[{role:'user',content:'Exit without terminal frame.'}]);
  assert.equal((await response.json()).error.code,'upstream_rate_limit');
  await assert.rejects(ask(make(),[initial]),{code:'native_turn_outcome_unknown'});
  assert.equal(JSON.parse(await readFile(join(dir(),'pending.json'),'utf8')).phase,'submitting');
});

test('a terminal error after tool receipt preserves the unresolved action boundary',{timeout:12000},async t=>{
  const {make,dir}=await setup(t);const bridge=make();
  const user={role:'user',content:'Call read_marker.'};
  const call=await answer(bridge,[user]);
  const response=await ask(bridge,[user,call,{role:'tool',tool_call_id:call.tool_calls[0].id,content:'QUOTA_AFTER_TOOL'}]);
  assert.equal((await response.json()).error.code,'upstream_quota');
  await assert.rejects(ask(make(),[initial]),{code:'native_turn_outcome_unknown'});
  const pending=JSON.parse(await readFile(join(dir(),'pending.json'),'utf8'));
  assert.equal(pending.phase,'tool_results_received');
  assert.deepEqual(pending.receipts,[call.tool_calls[0].id]);
});

for(const mismatch of [undefined,'operation','nativeSession']) {
  test(`a committed checkpoint ${mismatch?'with a different '+mismatch:'with its matching'} pending record ${mismatch?'stays blocked':'resumes'}`,{timeout:12000},async t=>{
    let pending;
    const {make,dir}=await setup(t,(e,root)=>{
      if(e.event==='before_checkpoint')pending=JSON.parse(readFileSync(join(root,readdirSync(root)[0],'pending.json'),'utf8'));
    });
    const first=make();const prior=await answer(first,[initial]);first.close();
    if(mismatch==='operation')pending.id=randomUUID();
    if(mismatch==='nativeSession')pending.sessionId=randomUUID();
    await writeFile(join(dir(),'pending.json'),JSON.stringify(pending));
    const messages=[initial,prior,{role:'user',content:'Continue from the completed response.'}];
    if(mismatch)await assert.rejects(ask(make(),messages),{code:'native_turn_outcome_unknown'});
    else {
      const next=JSON.parse((await answer(make(),messages)).content);
      assert.equal(next.nativeId,JSON.parse(prior.content).nativeId);
      assert.equal(next.turn,2);
    }
  });
}

test('a late failure for an old operation cannot clear a new reservation',async t=>{
  const root=await mkdtemp(join(tmpdir(),'wb-owned-cleanup-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const first=await createSessionStore(root).open('same-chat');
  const old={version:1,id:randomUUID(),sessionId:randomUUID(),phase:'submitting',receipts:[]};
  await first.reserve(old);await first.release();
  const current=await createSessionStore(root).open('same-chat');
  const fresh={...old,id:randomUUID(),sessionId:randomUUID()};
  await current.reserve(fresh);
  await first.fail(old,'upstream_rate_limit');
  assert.deepEqual(JSON.parse(await readFile(join(root,'same-chat','pending.json'),'utf8')),fresh);
  await assert.rejects(readFile(join(root,'same-chat','failed.json'),'utf8'),{code:'ENOENT'});
});

for(const mismatch of [undefined,'operation','nativeSession']) {
  test(`a failed terminal marker ${mismatch?'with a different '+mismatch:'with its matching'} pending record ${mismatch?'stays blocked':'finishes cleanup'}`,async t=>{
    const root=await mkdtemp(join(tmpdir(),'wb-failed-marker-'));
    t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
    const store=await createSessionStore(root).open('failed-chat');
    const operation={version:1,id:randomUUID(),sessionId:randomUUID(),phase:'submitting',receipts:[]};
    await store.reserve(operation);
    assert.equal(await store.fail(operation,'upstream_rate_limit'),true);
    const leftover={...operation};
    if(mismatch==='operation')leftover.id=randomUUID();
    if(mismatch==='nativeSession')leftover.sessionId=randomUUID();
    const path=join(root,'failed-chat','pending.json');
    await writeFile(path,JSON.stringify(leftover));
    const reopened=await createSessionStore(root).open('failed-chat');
    if(mismatch){
      assert.deepEqual(reopened.inFlight,leftover);
      assert.deepEqual(JSON.parse(await readFile(path,'utf8')),leftover);
    }else {
      assert.equal(reopened.inFlight,null);
      await assert.rejects(readFile(path,'utf8'),{code:'ENOENT'});
    }
  });
}
