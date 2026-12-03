import assert from 'node:assert/strict';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {createNativeBridge} from '../src/native.mjs';

const fixture=fileURLToPath(new URL('../fixtures/cli-tool-round.mjs',import.meta.url));
const auth={type:'oauth',uid:'import-owner',domain:'www.workbuddy.ai',access:'fixture-import-failure'};
const backup={...auth,uid:'import-backup',access:'fixture'};
const tools=[{type:'function',function:{name:'read_marker',parameters:{type:'object',properties:{}}}}];
const importedId='call_previously_completed';
const history=[{role:'user',content:'Read the marker from an earlier client.'},
  {role:'assistant',content:null,tool_calls:[{type:'function',id:importedId,function:{name:'read_marker',arguments:'{}'}}]},
  {role:'tool',tool_call_id:importedId,content:'ALREADY_EXECUTED_ONCE'},
  {role:'user',content:'Continue using the recorded result without executing it again.'}];
const ordinary=[{role:'user',content:'Complete without tools.'}];

async function setup(t) {
  const root=await mkdtemp(join(tmpdir(),'wb-imported-history-'));const bridges=[];
  const make=()=>{const b=createNativeBridge('workbuddy-ai',{stateRoot:root,cli:()=>fixture});bridges.push(b);return b;};
  const bridge=make();
  t.after(async()=>{bridges.forEach(b=>b.close());await rm(root,{recursive:true,force:true,maxRetries:5});});
  const ask=(messages=history,credential=auth,{scope='same-import-chat',stream=false,signal,via=bridge}={})=>via(
    'https://example.invalid/v1/chat/completions',{headers:{'x-magpie-workbuddy-session':scope},signal,
      body:JSON.stringify({model:'hy4flash-free',messages,tools,stream})},credential);
  const states=async name=>{
    const values=[];
    for(const dir of await readdir(root)){
      try{values.push(JSON.parse(await readFile(join(root,dir,name),'utf8')));}catch(e){if(e.code!=='ENOENT')throw e;}
    }
    return values;
  };
  return {ask,make,states,bridge};
}
const message=async response=>(await response.json()).choices[0].message;

test('a confirmed failed import separates historical IDs and permits the same account next round',{timeout:12000},async t=>{
  const {ask,states}=await setup(t);
  assert.equal((await (await ask()).json()).error.code,'upstream_rate_limit');
  const next=await message(await ask(ordinary));
  assert.equal(next.tool_calls,undefined);
  const [failed]=await states('failed.json');
  assert.deepEqual(failed.receipts,[]);
  assert.deepEqual(failed.historicalReceipts,[importedId]);
});

test('a confirmed failed import permits an explicitly selected backup without repeating historical tools',{timeout:12000},async t=>{
  const {ask}=await setup(t);
  assert.equal((await (await ask()).json()).error.code,'upstream_rate_limit');
  const next=await message(await ask(history,backup));
  assert.equal(next.tool_calls,undefined);
  assert.match(JSON.parse(next.content).transcript,/ALREADY_EXECUTED_ONCE/);
});

test('streaming failed imports roll back their early historical ownership claim',{timeout:12000},async t=>{
  const {ask}=await setup(t);
  assert.match(await (await ask(history,auth,{stream:true})).text(),/upstream_rate_limit/);
  assert.equal((await message(await ask(history,backup))).tool_calls,undefined);
});

test('safe cancellation of an imported stream releases historical claims for an explicitly selected backup',{timeout:12000},async t=>{
  const {ask}=await setup(t);const controller=new AbortController();
  const response=await ask(history,{...auth,access:'fixture-import-wait'},{stream:true,signal:controller.signal});
  controller.abort();assert.match(await response.text(),/cancelled/);
  assert.equal((await message(await ask(history,backup))).tool_calls,undefined);
});

test('an imported request without a terminal frame keeps same-account and foreign-account protection',{timeout:12000},async t=>{
  const {ask,states}=await setup(t);
  assert.equal((await (await ask(history,{...auth,access:'fixture-import-exit'})).json()).error.code,'upstream_rate_limit');
  await assert.rejects(ask(ordinary),{code:'native_turn_outcome_unknown'});
  await assert.rejects(ask(history,backup),{code:'tool_result_mismatch'});
  const [pending]=await states('pending.json');
  assert.deepEqual(pending.receipts,[]);
  assert.deepEqual(pending.historicalReceipts,[importedId]);
});

test('a new relay result after import remains unresolved after its terminal error',{timeout:12000},async t=>{
  const {ask,states}=await setup(t);const credential={...auth,access:'fixture-import-new-tool'};
  const call=await message(await ask(history,credential));
  const newId=call.tool_calls[0].id;assert.notEqual(newId,importedId);
  const messages=[...history,call,{role:'tool',tool_call_id:newId,content:'NEW_RELAY_EXECUTED_ONCE'}];
  assert.equal((await (await ask(messages,credential)).json()).error.code,'upstream_rate_limit');
  await assert.rejects(ask(ordinary),{code:'native_turn_outcome_unknown'});
  await assert.rejects(ask(history,backup),{code:'tool_result_mismatch'});
  const [pending]=await states('pending.json');
  assert.deepEqual(pending.historicalReceipts,[importedId]);
  assert.deepEqual(pending.receipts,[newId]);
});

test('successful imported receipts remain consumed after a plugin restart',{timeout:12000},async t=>{
  const {ask,make,states,bridge}=await setup(t);
  assert.equal((await message(await ask(history,backup))).tool_calls,undefined);
  await assert.rejects(ask(history,backup),{code:'tool_result_already_consumed'});
  bridge.close();
  await assert.rejects(ask(history,backup,{via:make()}),{code:'tool_result_already_consumed'});
  assert.ok((await states('complete.json'))[0].receipts.includes(importedId));
});

test('a failed backup import restores a prior real receipt owner and preserves the foreign-chat boundary',{timeout:12000},async t=>{
  const {ask}=await setup(t);const original={...backup,uid:'relay-original'};
  const user={role:'user',content:'Call read_marker.'};
  const first=await message(await ask([user],original));
  const messages=[user,first,{role:'tool',tool_call_id:first.tool_calls[0].id,content:'QUOTA_AFTER_TOOL'}];
  assert.equal((await (await ask(messages,original)).json()).error.code,'upstream_quota');
  assert.equal((await (await ask(messages,auth)).json()).error.code,'upstream_rate_limit');
  const third={...backup,uid:'third-explicit-account'};
  await assert.rejects(ask(messages,third,{scope:'foreign-chat'}),{code:'tool_result_mismatch'});
  assert.equal((await message(await ask(messages,third))).tool_calls,undefined);
});
