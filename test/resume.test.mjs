import assert from 'node:assert/strict';
import {mkdirSync,readdirSync} from 'node:fs';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {createNativeBridge} from '../src/native.mjs';

const fixture=fileURLToPath(new URL('../fixtures/cli-tool-round.mjs',import.meta.url));
const auth={type:'oauth',uid:'fixture-account',domain:'www.workbuddy.ai',access:'fixture'};
const marker={name:'read_marker',description:'Read the fixture marker',input_schema:{type:'object',properties:{}}};
const assistantText={role:'user',content:'Complete without tools.'};
const toolsFor=(wire,tools)=>wire==='messages'?tools:tools.map(({input_schema,...tool})=>({type:'function',function:{...tool,parameters:input_schema}}));

async function setup(t){
  const root=await mkdtemp(join(tmpdir(),'wb-resume-test-'));
  const trace=[];
  const bridges=[];
  const bridge=(onEvent=()=>{})=>{
    const fetch=createNativeBridge('workbuddy-ai',{cli:()=>fixture,stateRoot:root,trace:event=>{trace.push(event);onEvent(event);}});
    bridges.push(fetch);
    return fetch;
  };
  t.after(async()=>{
    bridges.forEach(fetch=>fetch.close());
    if(dirname(resolve(root))===resolve(tmpdir()))await rm(root,{recursive:true,force:true,maxRetries:5});
  });
  return {root,trace,bridge};
}

function request(fetch,messages,{wire='chat/completions',tools=[marker],stream=false,signal,model='hy4flash-free'}={}){
  return fetch(`https://example.invalid/v1/${wire}`,{signal,headers:{'x-magpie-workbuddy-session':'native-contract'},
    body:JSON.stringify({model,messages,tools:toolsFor(wire,tools),stream})},auth);
}

async function pendingPhase(root){
  return JSON.parse(await readFile(join(root,readdirSync(root)[0],'pending.json'),'utf8')).phase;
}

for(const wire of ['chat/completions','messages']){
  test(`${wire} resumes the original CLI session with only the new user message`,{timeout:12000},async t=>{
    const {bridge,trace}=await setup(t);
    const firstBridge=bridge();
    const body=await (await request(firstBridge,[assistantText],{wire})).json();
    const prior=wire==='messages'?{role:'assistant',content:body.content}:body.choices[0].message;
    const first=JSON.parse(wire==='messages'?prior.content.find(x=>x.type==='text').text:prior.content);
    firstBridge.close();
    const tools=[{...marker,name:'new_marker'}];
    const next=await (await request(bridge(),[assistantText,prior,{role:'user',content:'Now continue.'}],
      {wire,tools,model:'changed-model'})).json();
    const answer=JSON.parse(wire==='messages'?next.content.find(x=>x.type==='text').text:next.choices[0].message.content);
    assert.equal(answer.nativeId,first.nativeId);
    assert.equal(answer.turn,2);
    assert.equal(answer.model,'changed-model');
    assert.deepEqual(answer.tools,['new_marker']);
    assert.equal(wire==='messages'?next.usage.output_tokens:next.usage.completion_tokens,10);
    assert.deepEqual(trace.filter(x=>x.event==='prompt_submitted').map(({resumed,addedMessages,historicalMessages})=>
      ({resumed,addedMessages,historicalMessages})),[
      {resumed:false,addedMessages:1,historicalMessages:0},{resumed:true,addedMessages:1,historicalMessages:0},
    ]);
  });
}

test('client cancellation before tool dispatch permits the next user request',{timeout:12000},async t=>{
  const {bridge,trace,root}=await setup(t);
  const first=bridge();
  const signal=new AbortController();
  const messages=[{role:'user',content:'Wait until cancelled.'}];
  const response=await request(first,messages,{stream:true,signal:signal.signal});
  signal.abort();
  assert.match(await response.text(),/"code":"cancelled"/);
  const fresh=await (await request(first,[assistantText])).json();
  assert.equal(fresh.choices[0].message.tool_calls,undefined);
  assert.equal(trace.filter(x=>x.event==='prompt_submitted').length,2);
  const cancelled=JSON.parse(await readFile(join(root,readdirSync(root)[0],'cancelled.json'),'utf8'));
  assert.equal(cancelled.phase,'cancelled_before_tools');
  const again=await (await request(bridge(),[assistantText,fresh.choices[0].message,{role:'user',content:'Next user turn'}])).json();
  assert.equal(again.choices[0].message.tool_calls,undefined);
});

test('an unexplained disconnect remains pending until the outcome is checked',{timeout:12000},async t=>{
  const {bridge,root}=await setup(t);
  const first=bridge();
  const messages=[{role:'user',content:'Wait until cancelled.'}];
  const response=await request(first,messages,{stream:true});
  first.close();
  await response.body.cancel();
  await assert.rejects(request(bridge(),messages),{code:'native_turn_outcome_unknown'});
  assert.equal(await pendingPhase(root),'submitting');
});

test('a persisted tool wait accepts the callers exact completed results after restart',{timeout:12000},async t=>{
  const {bridge,trace,root}=await setup(t);
  const first=bridge();
  const messages=[{role:'user',content:'Call read_marker.'}];
  const reply=(await (await request(first,messages)).json()).choices[0].message;
  messages.push(reply,{role:'tool',tool_call_id:reply.tool_calls[0].id,content:'Executed once'});
  first.close();
  await assert.rejects(request(bridge(),[assistantText]),{code:'native_turn_outcome_unknown'});
  const wrong=[...messages.slice(0,-1),{...messages.at(-1),tool_call_id:'different-call'}];
  await assert.rejects(request(bridge(),wrong),{code:'tool_result_mismatch'});
  assert.equal(trace.filter(x=>x.event==='prompt_submitted').length,1);
  assert.equal(await pendingPhase(root),'awaiting_tools');
  const recovered=await (await request(bridge(),messages)).json();
  assert.equal(recovered.error,undefined);
  assert.equal(recovered.choices[0].message.tool_calls,undefined);
  assert.match(recovered.choices[0].message.content,/Executed once/);
  assert.equal(trace.filter(x=>x.event==='prompt_submitted').length,2);
});

test('a result followed by a checkpoint write failure is not automatically sent again',{timeout:12000},async t=>{
  const {bridge,root,trace}=await setup(t);
  const first=bridge(event=>{
    if(event.event==='before_checkpoint')mkdirSync(join(root,readdirSync(root)[0],'complete.json'));
  });
  const response=await request(first,[assistantText]);
  assert.equal((await response.json()).error.code,'native_turn_outcome_unknown');
  await assert.rejects(request(bridge(),[assistantText]),{code:'native_turn_outcome_unknown'});
  assert.equal(trace.filter(x=>x.event==='prompt_submitted').length,1);
  assert.equal(await pendingPhase(root),'cli_finished');
});

test('a completed tool receipt survives restart and a pending call keeps its original model',{timeout:12000},async t=>{
  const {bridge,trace}=await setup(t);
  const first=bridge();
  const messages=[{role:'user',content:'Call read_marker.'}];
  const reply=(await (await request(first,messages)).json()).choices[0].message;
  messages.push(reply,{role:'tool',tool_call_id:reply.tool_calls[0].id,content:'Executed once'});
  const completion=await (await request(first,messages,{model:'changed-model'})).json();
  assert.equal(completion.model,'hy4flash-free');
  first.close();
  await assert.rejects(request(bridge(),messages,{model:'changed-model'}),{code:'tool_result_already_consumed'});
  assert.equal(trace.filter(x=>x.event==='prompt_submitted').length,1);
});
