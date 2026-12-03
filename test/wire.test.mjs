import test from 'node:test';
import assert from 'node:assert/strict';
import {packResponse,parseRequest} from '../src/wire.mjs';
import {credentialEnv,createNativeBridge} from '../src/native.mjs';

const spec=options=>parseRequest('https://example.invalid/v1/chat/completions',JSON.stringify({
 model:'hy4flash-free',messages:[{role:'user',content:'hello'}],...options,
}));

test('preserves all official reasoning levels and recognizes the off setting',()=>{
 for(const effort of ['minimal','low','medium','high','xhigh','max']){
  assert.equal(spec({reasoning_effort:effort}).effort,effort);
 }
 assert.equal(spec({reasoning:{effort:'none'}}).thinking,'disabled');
 assert.equal(spec({reasoning_effort:'auto'}).effort,'');
});

test('cross-region OAuth is refused before a process is started',()=>{
 assert.throws(()=>credentialEnv('workbuddy',{type:'oauth',domain:'www.workbuddy.ai',access:'fixture'},'/test'),
  e=>e.code==='native_credentials_required');
 assert.equal(credentialEnv('workbuddy-ai',{type:'oauth',domain:'www.workbuddy.ai',access:'fixture'},'/test').CODEBUDDY_INTERNET_ENVIRONMENT,'public');
});
test('chat emits reasoning separately, tool ID and final marker',async()=>{
 const r=packResponse(spec({stream:true}),()=>{});
 r.delta('thinking','native reasoning');
 r.tool({id:'call_known',name:'read_marker',args:{tag:'one'}});
 r.finish('tool_calls');
 const text=await r.response.text();
 assert.match(text,/reasoning_content":"native reasoning"/);
 assert.match(text,/call_known/);
 assert.match(text,/finish_reason":"tool_calls"/);
 assert.match(text,/data: \[DONE\]/);
});
test('nonstream output reports native usage and preserves message content',async()=>{
 const r=packResponse(spec({}),()=>{});
 r.delta('text','OK');r.usage({input_tokens:2,output_tokens:1,cache_read_input_tokens:4});r.finish('stop');
 const v=await (await r.response).json();
 assert.equal(v.choices[0].message.content,'OK');
 assert.equal(v.usage.total_tokens,7);
 assert.equal(v.usage.prompt_tokens_details.cached_tokens,4);
});
test('tool results cannot attach to a nonexistent native conversation',async()=>{
 let launches=0;
 const native=createNativeBridge('workbuddy-ai',{cli:()=>{launches++;return 'invalid';}});
 await assert.rejects(native('https://example.invalid/v1/chat/completions',{body:JSON.stringify({
   model:'hy4flash-free',messages:[{role:'tool',tool_call_id:'wrong',content:'value'}],
 })},{type:'oauth',domain:'www.workbuddy.ai',access:'fixture'}),e=>e.code==='tool_result_mismatch');
 assert.equal(launches,0);
});
test('assistant history normalizes text parts and keeps external tool IDs',()=>{
 const p=parseRequest('https://example.invalid/v1/messages',JSON.stringify({
  model:'auto',messages:[{role:'assistant',content:[{type:'text',text:'A'},{type:'thinking',thinking:'ignore'},
    {type:'text',text:'B'},{type:'tool_use',id:'call_one',name:'probe',input:{}}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'call_one',content:'X'}]}],
 }));
 assert.deepEqual(p.messages[0].content,[{type:'text',text:'AB'}]);
 assert.equal(p.results[0].id,'call_one');
});
