import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {createNativeBridge} from '../src/native.mjs';

const fixture=fileURLToPath(new URL('../fixtures/cli-tool-round.mjs',import.meta.url));
const auth={type:'oauth',uid:'robustness-account',domain:'www.workbuddy.ai',access:'fixture'};
const tool={type:'function',function:{name:'read_marker',description:'Local fixture',parameters:{type:'object',properties:{}}}};

async function setup(t){
  const root=await mkdtemp(join(tmpdir(),'wb-lifecycle-'));
  let launches=0;
  const bridge=createNativeBridge('workbuddy-ai',{stateRoot:root,cli:()=>{launches++;return fixture;}});
  t.after(async()=>{bridge.close();await rm(root,{recursive:true,force:true,maxRetries:5});});
  const ask=(signal,messages=[{role:'user',content:'Complete without tools.'}],credential=auth)=>bridge('https://example.invalid/v1/chat/completions',{
    headers:{'x-magpie-workbuddy-session':'lifecycle'},signal,
    body:JSON.stringify({model:'hy4flash-free',messages,tools:[tool]}),
  },credential);
  return {bridge,ask,launches:()=>launches};
}

test('closing during preparation prevents the pending request from launching the CLI',{timeout:10000},async t=>{
  const {bridge,ask,launches}=await setup(t);
  const pending=ask();
  bridge.close();
  await assert.rejects(pending,{code:'cancelled'});
  assert.equal(launches(),0);
});

test('a refreshed credential returns a pending result to its existing native call',{timeout:10000},async t=>{
  const {ask,launches}=await setup(t);
  const messages=[{role:'user',content:'Call read_marker.'}];
  const first=(await (await ask(undefined,messages)).json()).choices[0].message;
  const id=first.tool_calls[0].id;
  messages.push(first,{role:'tool',tool_call_id:id,content:'Accepted after refresh'});
  const second=await (await ask(undefined,messages,{...auth,access:'refreshed-token'})).json();
  assert.equal(second.choices[0].message.tool_calls,undefined);
  assert.match(second.choices[0].message.content,/Accepted after refresh/);
  assert.equal(launches(),1);
});

test('the next user turn after refresh resumes the same native session in a new CLI',{timeout:10000},async t=>{
  const {ask,launches}=await setup(t);
  const messages=[{role:'user',content:'Complete without tools.'}];
  const first=(await (await ask(undefined,messages)).json()).choices[0].message;
  const previous=JSON.parse(first.content);
  messages.push(first,{role:'user',content:'Continue after refresh.'});
  const second=await (await ask(undefined,messages,{...auth,access:'refreshed-token'})).json();
  const current=JSON.parse(second.choices[0].message.content);
  assert.equal(current.nativeId,previous.nativeId);
  assert.equal(current.turn,2);
  assert.equal(launches(),2);
});

test('cancelling before preparation continues prevents a CLI launch',{timeout:10000},async t=>{
  const {ask,launches}=await setup(t);
  const controller=new AbortController();
  const pending=ask(controller.signal);
  controller.abort();
  await assert.rejects(pending,{code:'cancelled'});
  assert.equal(launches(),0);
});

for(const moment of ['turn_reserved','prompt_submitted']) {
  test(`closing at ${moment} settles a nonstream response and sends no later packet`,{timeout:10000},async t=>{
    const root=await mkdtemp(join(tmpdir(),'wb-close-reservation-'));
    let bridge;
    const events=[];
    bridge=createNativeBridge('workbuddy-ai',{stateRoot:root,cli:()=>fixture,
      trace(event){events.push(event.event);if(event.event===moment)bridge.close();}});
    t.after(async()=>{bridge.close();await rm(root,{recursive:true,force:true,maxRetries:5});});
    const pending=bridge('https://example.invalid/v1/chat/completions',{
      headers:{'x-magpie-workbuddy-session':'close-after-reserve'},
      body:JSON.stringify({model:'hy4flash-free',messages:[{role:'user',content:'Complete without tools.'}],tools:[tool]}),
    },auth);
    let timeout;
    const outcome=await Promise.race([
      pending.then(async response=>({code:(await response.json()).error?.code}),error=>({code:error.code})),
      new Promise(resolve=>{timeout=setTimeout(()=>resolve({code:'unresolved'}),2000);}),
    ]).finally(()=>clearTimeout(timeout));
    assert.equal(outcome.code,'cancelled');
    assert.ok(events.includes(moment));
    if(moment==='turn_reserved')assert.ok(!events.includes('prompt_submitted'));
  });
}
