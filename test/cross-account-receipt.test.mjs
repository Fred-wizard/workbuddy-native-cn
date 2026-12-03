import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createNativeBridge} from '../src/native.mjs';
const fixture=fileURLToPath(new URL('../fixtures/cli-tool-round.mjs',import.meta.url));
test('an explicit quota handoff cannot change an original tool result payload',{timeout:12000},async t=>{
 const bridge=createNativeBridge('workbuddy-ai',{cli:()=>fixture});t.after(()=>bridge.close());
 const auth={type:'oauth',domain:'www.workbuddy.ai',access:'fixture'};
 const tools=[{type:'function',function:{name:'read_marker',parameters:{type:'object',properties:{}}}}];
 const messages=[{role:'user',content:'Call read_marker.'}];
 const ask=credential=>bridge('http://example.invalid/v1/chat/completions',{headers:{'x-magpie-workbuddy-session':'same-chat'},body:JSON.stringify({model:'hy4flash-free',messages,tools})},credential);
 const call=(await (await ask(auth)).json()).choices[0].message;
 messages.push(call,{role:'tool',tool_call_id:call.tool_calls[0].id,content:'QUOTA_AFTER_TOOL'});
 assert.equal((await (await ask(auth)).json()).error.code,'upstream_quota');
 messages.at(-1).content='DIFFERENT_RESULT';
 await assert.rejects(ask({...auth,access:'explicit-backup'}),{code:'tool_result_conflict'});
});
