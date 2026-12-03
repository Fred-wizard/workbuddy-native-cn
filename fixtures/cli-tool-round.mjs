import {readFileSync, writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {join} from 'node:path';

const arg = name => {const index=process.argv.indexOf(name);return index<0?undefined:process.argv[index+1];};
const controls=()=>({model:arg('--model'),effort:arg('--effort'),maxTokens:process.env.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS,thinking:process.env.MAX_THINKING_TOKENS,system:arg('--system-prompt-file')?readFileSync(arg('--system-prompt-file'),'utf8'):'',allowedTools:arg('--allowedTools')});
const {mcpServers} = JSON.parse(readFileSync(arg('--mcp-config'), 'utf8'));
const [, endpoint, authorization] = mcpServers.relay.args;
const output = value => process.stdout.write(JSON.stringify(value) + '\n');
const read = createInterface({input: process.stdin});
const resumed=process.argv.includes('--resume');
const nativeId=resumed?arg('--resume'):process.argv.includes('--session-id')?arg('--session-id'):undefined;
const nativeLog=nativeId&&join(process.env.CODEBUDDY_CONFIG_DIR,`fixture-${nativeId}.json`);
async function toolNames() {
  const response = await fetch(endpoint, {
    method: 'POST', headers: {authorization, 'content-type': 'application/json'},
    body: JSON.stringify({method: 'tools/list'}),
  });
  return (await response.json()).tools.map(tool => tool.name);
}
output({type: 'system', subtype: 'init', model: arg('--model'), session_id:nativeId});

let turns = 0;
const usage = (tokens, output=0) => ({input_tokens: tokens, output_tokens: output, cache_read_input_tokens: tokens/5, cache_creation_input_tokens: 0});
function turnUsage(turn, kind, counts) {
  return {'codebuddy.ai/turnUsage': {version: 1, scope: 'turn', kind, requestId: `turn-${turn}`, total: {usage: counts}}};
}
const stage = (turn, counts) => output({type: 'system', subtype: 'usage_update', _meta: turnUsage(turn, 'stage', counts)});
if(resumed) {
  turns=JSON.parse(readFileSync(nativeLog,'utf8')).turn;
  output({type:'system',subtype:'usage_update',_meta:turnUsage(turns,'snapshot',usage(100,10))});
  output({type:'result',subtype:'success',result:'History delivered'});
}

for await (const line of read) {
  const input = JSON.parse(line);
  const turn = ++turns;
  if(process.env.CODEBUDDY_AUTH_TOKEN==='fixture-rate-after-quota-log')process.stderr.write('14018 credits exhausted\n');
  const transcript = input.message.content[0]?.text;
  if(nativeId)output({type:'user',isReplay:true});
  if(transcript==='Fail before tools with 429.') {
    output({type:'result',subtype:'error_during_execution',is_error:true,errors:['429 rate limit']});
    continue;
  }
  if(transcript==='Exit without terminal frame.') {
    process.stderr.write('429 rate limit');
    process.exit(1);
  }
  if (transcript === 'Wait until cancelled.') {
    await new Promise(() => {});
  }
  if(nativeId&&(transcript==='Complete without tools.'||resumed)) {
    stage(turn,usage(100,10));
    writeFileSync(nativeLog,JSON.stringify({turn}));
    output({type:'stream_event',event:{type:'content_block_delta',delta:{type:'thinking_delta',thinking:'Fixture reasoning'}}});
    output({type:'result',subtype:'success',usage:usage(turn*100,turn*10),_meta:turnUsage(turn,'snapshot',usage(100,10)),
      result:JSON.stringify({turn,nativeId,...controls(),tools:await toolNames(),permissionMode:arg('--permission-mode'),builtinTools:arg('--tools'),effort:arg('--effort'),maxTokens:process.env.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS,thinking:process.env.MAX_THINKING_TOKENS,region:process.env.CODEBUDDY_INTERNET_ENVIRONMENT})});
    continue;
  }
  if (transcript?.includes('Earlier actions are historical.')) {
    const behavior=process.env.CODEBUDDY_AUTH_TOKEN;
    if(behavior==='fixture-scenario'&&!transcript.includes('RECORDED_EFFECT')) {
      const value=await fetch(endpoint,{method:'POST',headers:{authorization,'content-type':'application/json'},body:JSON.stringify({method:'tools/call',params:{name:'read_marker',arguments:{}}})});
      output({type:'result',subtype:'success',result:JSON.stringify({turn,nativeId,value:await value.json()})});
      continue;
    }
    if(behavior==='fixture-import-failure') {
      output({type:'result',subtype:'error_during_execution',is_error:true,errors:['429 rate limit']});
      continue;
    }
    if(behavior==='fixture-import-exit') {
      process.stderr.write('429 rate limit');
      process.exit(1);
    }
    if(behavior==='fixture-import-wait')await new Promise(()=>{});
    if(behavior==='fixture-import-new-tool') {
      await fetch(endpoint,{method:'POST',headers:{authorization,'content-type':'application/json'},
        body:JSON.stringify({method:'tools/call',params:{name:'read_marker',arguments:{}}})});
      output({type:'result',subtype:'error_during_execution',is_error:true,errors:['429 rate limit']});
      continue;
    }
    if(nativeId)writeFileSync(nativeLog,JSON.stringify({turn}));
    output({type: 'result', subtype: 'success', result: JSON.stringify({turn, nativeId, ...controls(),transcript, tools: await toolNames()})});
    continue;
  }
  if (turn === 1) {
    stage(turn, usage(100, 10));
    stage(turn, usage(100, 10));
    const result = await fetch(endpoint, {
      method: 'POST', headers: {authorization, 'content-type': 'application/json'},
      body: JSON.stringify({method: 'tools/call', params: {name: 'read_marker', arguments: {}}}),
    });
    const value = await result.json();
    if(process.env.CODEBUDDY_AUTH_TOKEN==='fixture-auth-fails-after-tool'){output({type:'result',subtype:'error_during_execution',is_error:true,errors:['401 invalid token']});continue;}
    if(process.env.CODEBUDDY_AUTH_TOKEN==='fixture-quota-eof'){process.stderr.write('14018 credits exhausted\n');process.exit(1);}
    if(process.env.CODEBUDDY_AUTH_TOKEN==='fixture-rate-after-quota-log'){output({type:'result',subtype:'error_during_execution',is_error:true,errors:['429 rate limit']});continue;}
    if(value.content?.[0]?.text==='QUOTA_AFTER_TOOL') {
      output({type:'result',subtype:'error_during_execution',is_error:true,errors:['14018 credits exhausted']});
      continue;
    }
    if(nativeId)writeFileSync(nativeLog,JSON.stringify({turn}));
    const totals = usage(150, 15);
    output({type: 'system', subtype: 'usage_update', _meta: turnUsage(turn, 'snapshot', totals)});
    output({type: 'result', subtype: 'success', usage: totals, _meta: turnUsage(turn, 'snapshot', totals),
      result: JSON.stringify({turn,...controls(),value,tools:await toolNames()})});
  } else {
    output({type: 'system', subtype: 'usage_update', _meta: turnUsage(turn-1, 'snapshot', usage(150, 15))});
    output({type: 'result', subtype: 'success', usage: usage(175, 20), _meta: turnUsage(turn, 'snapshot', usage(25, 5)),
      result: JSON.stringify({turn})});
  }
}
