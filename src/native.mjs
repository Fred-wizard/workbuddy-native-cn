import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, basename, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { packResponse, parseRequest, sanitizeUsage } from './wire.mjs';
import { createSessionStore, digest as receiptDigest } from './session-store.mjs';
import { StateError } from './state-lock.mjs';
import { initialPrompt } from './transcript.mjs';

const require = createRequire(import.meta.url);
const relay = fileURLToPath(new URL('./relay.mjs', import.meta.url));
const idleMs = 5 * 60_000;
const turnMs = 3 * 60_000;
const toolBatchMs = 80;
const maxSessions = 12;
const maxConsumedCalls = 2048;
const maxFinishedTurns = 128;
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const runtimeFingerprint=(site,auth,spec)=>hash(hash(site,auth?.uid,auth?.domain,auth?.enterpriseId,auth?.access??auth?.key),spec.model,spec.effort,spec.system,spec.maxTokens,spec.thinking,spec.tools);
const emptyUsage = sanitizeUsage({input_tokens:0, output_tokens:0});
const outcomeUnknown = () => new BridgeError(409,'native_turn_outcome_unknown','The previous native turn has no confirmed completion. Use the read-only recovery inspector before retrying.');
const storageError = error => error instanceof StateError ? new BridgeError(error.status,error.code,error.message) : outcomeUnknown();

function usageDifference(total, previous) {
  return Object.fromEntries(Object.entries(total).map(([field, value]) => [field, Math.max(0, value - previous[field])]));
}

export class BridgeError extends Error {
  constructor(status, code, message, { upstreamCode, retryable } = {}) {
    super(message);
    Object.assign(this,{status,code,upstreamCode,retryable});
  }
}

function sourceCli() {
  if (process.env.MAGPIE_WORKBUDDY_CLI_JS) {
    if (!isAbsolute(process.env.MAGPIE_WORKBUDDY_CLI_JS)) {
      throw new BridgeError(503,'native_cli_path','MAGPIE_WORKBUDDY_CLI_JS must be an absolute path to the official CLI JavaScript entry.');
    }
    return process.env.MAGPIE_WORKBUDDY_CLI_JS;
  }
  return join(dirname(require.resolve('@tencent-ai/codebuddy-code/package.json')), 'bin','codebuddy');
}

export function credentialEnv(site, auth, dir) {
  const cn = site === 'workbuddy';
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !/^(?:CODEBUDDY_|ANTHROPIC_(?:BASE_URL|API_KEY|AUTH_TOKEN)$)/i.test(k)));
  Object.assign(env,{CODEBUDDY_INTERNET_ENVIRONMENT:cn?'internal':'public',CODEBUDDY_CONFIG_DIR:dir,
    CODEBUDDY_FIRST_RUN_MCP_PREWAIT_TIMEOUT_MS:'8000'});
  if (auth?.type === 'api' && typeof auth.key === 'string' && auth.key) {
    env.CODEBUDDY_API_KEY = auth.key;
    return env;
  }
  const domain=String(auth?.domain||'').replace(/^https:\/\//i,'').replace(/\/$/,'').toLowerCase();
  const accepted = cn ? /^(?:(?:www\.)?(?:workbuddy|codebuddy)\.cn|copilot\.tencent\.com)$/ : /^(?:www\.)?workbuddy\.ai$/;
  if (auth?.type!=='oauth'||typeof auth.access!=='string'||!auth.access||!accepted.test(domain)) {
    throw new BridgeError(401,'native_credentials_required','Use a valid WorkBuddy credential for this provider region.');
  }
  const expires=Number(auth.expires);
  if(expires>0 && (expires<1e12?expires*1000:expires)<=Date.now()){
    throw new BridgeError(401,'native_credentials_expired','WorkBuddy credential expired. Refresh the account through Magpie.');
  }
  env.CODEBUDDY_AUTH_TOKEN=auth.access;
  return env;
}

function nativeError(record, stderr) {
  const reported=[record?.result,record?.error?.message,record?.error?.code,...(Array.isArray(record?.errors)?record.errors:[])]
    .filter(x=>typeof x==='string'||typeof x==='number').join(' ');
  const details=record?reported:String(stderr??'');
  if (record && /Illegal API invocation from an unapproved channel/i.test(details) &&
      (/\b11128\b/.test(details) || /\b400\b/.test(details))) {
    return new BridgeError(400,'upstream_channel_rejected',
      'WorkBuddy rejected this request: Illegal API invocation from an unapproved channel (upstream 11128). This request is not retryable.',
      {upstreamCode:11128,retryable:false});
  }
  if (record && /\b11128\b/.test(details)) {
    const reason=[record.error?.message,...(Array.isArray(record.errors)?record.errors:[]),record.result]
      .find(value=>typeof value==='string'&&value.trim()&&!/^\s*11128\s*$/.test(value))
      ?.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,240);
    return new BridgeError(400,'upstream_request_rejected',
      'WorkBuddy rejected this request (upstream 11128). '+(reason||'No rejection reason was provided.')+' This request is not retryable.',
      {upstreamCode:11128,retryable:false});
  }
  if (/\b14018\b|(?:credits|quota).{0,20}exhausted/i.test(details)) {
    return new BridgeError(429,'upstream_quota','WorkBuddy reported exhausted credits or model quota.');
  }
  if (/\b(?:429|6004)\b|rate.limit|too many requests/i.test(details)) {
    return new BridgeError(429,'upstream_rate_limit','WorkBuddy reported a model rate limit; the model was not switched.');
  }
  if (/\b11140\b|account restricted/i.test(details)) {
    return new BridgeError(403,'account_restricted','WorkBuddy has restricted this account.');
  }
  if (/\b401\b|authentication required|not signed in|invalid.{0,12}token/i.test(details)) {
    return new BridgeError(401,'native_auth_failed','The official WorkBuddy CLI could not authenticate.');
  }
  return new BridgeError(502,'native_turn_failed','The official WorkBuddy CLI ended the request with an error.');
}

function requestBody(req) {
  return new Promise((resolve,reject)=>{
    let bytes=0;
    const parts=[];
    req.on('data',b=>{
      bytes+=b.length;
      if(bytes>1024*1024){reject(Error('tool request too large'));req.destroy();}
      else parts.push(b);
    });
    req.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(parts)));}catch(e){reject(e);}});
    req.on('error',reject);
  });
}

class NativeSession {
  constructor(manager, key, spec, runtimeKey, durable) {
    this.manager=manager;
    this.key=key;
    this.spec=spec;
    this.runtimeKey=runtimeKey;
    this.durable=durable;
    this.pending=new Map();
    this.queued=[];
    this.secret=randomBytes(24).toString('hex');
    this.history=null;
    this.toolRound=false;
    this.sessionUsage=emptyUsage;
    this.finishedTurns=new Set();
    this.historicalClaims=[];
    this.nativeGeneration=randomUUID();
    this.generation=this.nativeGeneration;
  }
  async start(auth,recoveredResults,signal) {
    let { spec }=this;
    const active=()=>{
      if(this.closed||this.manager.closed||signal?.aborted)throw new BridgeError(499,'cancelled','Cancelled before the official WorkBuddy CLI started.');
    };
    try {
      active();
      if(this.durable) {
        this.store=await this.manager.store.open(this.key,{handoffScope:this.handoffScope});
        active();
        if(recoveredResults&&(this.store.inFlight||this.store.recovery)){
          const original=await this.store.getConfiguration(this.store.inFlight??this.store.recovery);
          spec={...spec,...original};this.spec=spec;this.restoredConfiguration=original;
          this.runtimeKey=runtimeFingerprint(this.manager.site,auth,spec);
        }
        if(this.authorizeModel)await this.authorizeModel(spec.model);
        if(this.store.inFlight&&recoveredResults&&await this.store.recoverTools(
          this.store.inFlight,recoveredResults)) {
          this.store=await this.manager.store.open(this.key,{handoffScope:this.handoffScope});
          active();
        }
        if(this.store.recovery&&!recoveredResults)throw new BridgeError(409,'recovery_context_required','Use the recorded tool results and original call description from recovery inspection to continue this unfinished round.');
        const {checkpoint,inFlight}=this.store;
        if(inFlight) throw outcomeUnknown();
        if(recoveredResults?.some(result=>checkpoint?.receipts?.includes(result.id))) {
          throw new BridgeError(409,'tool_result_already_consumed','WorkBuddy already accepted this tool result.');
        }
        this.dir=this.store.dir;
        this.nativeId=randomUUID();
        if(!recoveredResults&&checkpoint?.version===1&&/^[a-f0-9-]{36}$/i.test(checkpoint.sessionId)
           &&Number.isSafeInteger(checkpoint.length)&&checkpoint.length>0&&checkpoint.length<spec.messages.length
           &&hash(spec.messages.slice(0,checkpoint.length))===checkpoint.digest) {
          this.nativeId=checkpoint.sessionId;
          this.history=spec.messages.slice(0,checkpoint.length);
          this.sessionUsage=sanitizeUsage(checkpoint.sessionUsage);
          this.finishedTurns=new Set(checkpoint.finishedTurns??[]);
          this.resuming=true;
        }
      } else {if(this.authorizeModel)await this.authorizeModel(spec.model);this.dir=await mkdtemp(join(tmpdir(),'wb-native-'));}
      active();
      this.runtimeDir=this.durable?await mkdtemp(join(tmpdir(),'wb-native-')):this.dir;
      active();
      const profile=join(this.dir,'profile'), cwd=join(this.dir,'workspace');
      await mkdir(profile,{recursive:true});await mkdir(cwd,{recursive:true});
      active();
      const env=credentialEnv(this.manager.site,auth,profile);
      if(spec.maxTokens)env.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS=String(spec.maxTokens);
      this.server=createServer((req,res)=>this.onTool(req,res));
      await new Promise((ok,reject)=>{
        this.server.once('error',reject);
        this.server.listen(0,'127.0.0.1',ok);
      });
      active();
      const node=process.env.MAGPIE_WORKBUDDY_NODE||'node';
      const mcp=join(this.runtimeDir,'mcp.json');
      const addr='http://127.0.0.1:'+this.server.address().port;
      await writeFile(mcp,JSON.stringify({mcpServers:spec.tools.length?{relay:{
        type:'stdio',command:node,args:[relay,addr,this.secret],alwaysLoad:true,
      }}:{}}));
      const args=[this.manager.cli(),'-p','--input-format','stream-json','--output-format','stream-json',
        '--include-partial-messages','--verbose','--model',spec.model,'--fallback-model',spec.model,
        '--permission-mode','dontAsk','--tools','','--strict-mcp-config','--mcp-config',mcp,
        '--setting-sources',''];
      if(this.durable) args.push(this.resuming?'--resume':'--session-id',this.nativeId,'--replay-user-messages');
      else args.push('--no-session-persistence');
      if(spec.tools.length)args.push('--allowedTools',spec.tools.map(x=>'mcp__relay__'+x.name).join(','));
      if(spec.effort)args.push('--effort',spec.effort);
      if(spec.thinking==='disabled')env.MAX_THINKING_TOKENS='0';
      if(spec.system){
        const systemFile=join(this.runtimeDir,'instructions.txt');
        await writeFile(systemFile,spec.system);
        args.push('--system-prompt-file',systemFile);
      }
      active();
      this.child=spawn(node,args,{cwd,env,stdio:['pipe','pipe','pipe'],windowsHide:true});
      this.child.stdin.on('error',()=>{});
      this.stderr='';
      this.child.stderr.on('data',b=>{this.stderr=(this.stderr+String(b)).slice(-6000);});
      const lines=createInterface({input:this.child.stdout});
      lines.on('line',l=>{let item;try{item=JSON.parse(l);}catch{return;}void this.onEvent(item).catch(()=>this.fail(outcomeUnknown()));});
      this.child.once('error',()=>this.fail(new BridgeError(503,'native_cli_unavailable','Could not start the official WorkBuddy CLI.')));
      this.child.once('close',()=>{if(!this.closed&&!this.completing)this.fail(nativeError(null,this.stderr));});
    } catch(e) {
      this.close();
      if(e instanceof BridgeError)throw e;
      if(e instanceof StateError)throw storageError(e);
      throw new BridgeError(503,'native_cli_unavailable','Could not prepare the official WorkBuddy CLI workspace.');
    }
  }
  async onTool(req,res) {
    if(req.method!=='POST'||req.headers.authorization!==this.secret||this.closed){res.writeHead(403).end();return;}
    try {
      const item=await requestBody(req);
      if(item.method==='tools/list'){write(res,{tools:this.spec.tools.map(({schema,...t})=>({...t,inputSchema:schema}))});return;}
      if (item.method!=='tools/call') { res.writeHead(400).end();return; }
      const tool=this.spec.tools.find(t=>t.name===item.params?.name);
      const args=item.params?.arguments??{};
      if(!tool||typeof args!=='object'||!args||Array.isArray(args)||(!this.view&&!this.toolRound)){
        res.writeHead(409).end();return;
      }
      const call={id:'call_'+randomUUID().replace(/-/g,''),name:tool.name,args,res,sent:false};
      this.pending.set(call.id,call);
      this.manager.calls.set(call.id,this);
      this.queued.push(call);
      this.scheduleTools();
    } catch {if(!res.destroyed)res.writeHead(400).end();}
  }
  scheduleTools() {
    if(!this.view||!this.queued.length||this.toolTimer)return;
    this.toolTimer=setTimeout(async ()=>{
      if(!this.view||!this.queued.length){this.toolTimer=null;return;}
      const calls=this.queued.splice(0);
      this.operation.phase='awaiting_tools';
      this.operation.nativeEvidence={kind:'cli_tool_request',observedAt:new Date().toISOString(),receiptAcknowledgement:null};
      this.operation.tools=calls.map(call=>call.id);
      if(this.store) {
        try {
          await this.store.offer(this.operation,calls);
          await this.store.record(this.operation);
        } catch(e) { this.fail(storageError(e));return; }
        if(!this.view||this.closed){this.toolTimer=null;return;}
      }
      this.toolTimer=null;
      for(const c of calls){c.sent=true;this.view.tool(c);this.manager.trace({event:'tool_call_exposed',chat:this.key,operationId:this.operation.id,generation:this.generation,toolCallId:c.id});}
      this.toolRound=true;
      this.history=[...this.spec.messages,this.view.assistant()];
      this.finishView('tool_calls');
    },toolBatchMs);
  }
  async begin(spec,signal,recoveredResults) {
    if(this.closed)throw new BridgeError(409,'native_session_closed','WorkBuddy session is no longer available.');
    if(this.view||this.preparing)throw new BridgeError(409,'native_session_busy','A WorkBuddy response is already active.');
    if(spec.results.length) {
      const ids=new Set(spec.results.map(x=>x.id));
      const offered=[...this.pending.values()].filter(c=>c.sent);
      if(!this.toolRound||ids.size!==spec.results.length||offered.length!==ids.size||offered.some(c=>!ids.has(c.id))){
        throw new BridgeError(409,'tool_result_mismatch','Tool results must match the active WorkBuddy tool batch.');
      }
    }
    if(signal?.aborted){
      if(!spec.results.length)this.close();
      throw new BridgeError(499,'cancelled','Cancelled by the client.');
    }
    if(!spec.results.length) {
      this.operation={version:1,id:randomUUID(),attemptId:randomUUID(),sessionId:this.nativeId,generation:this.generation,nativeGeneration:this.nativeGeneration,phase:'submitting',
        configuration:{model:spec.model,effort:spec.effort,maxTokens:spec.maxTokens??null,thinking:spec.thinking,systemDigest:hash(spec.system),toolsDigest:hash(spec.tools)},
        receipts:[],historicalReceipts:(recoveredResults??[]).map(result=>result.id)};
      this.historicalClaims=[];
    }
    if(this.store) {
      this.preparing=true;
      try {
        if(spec.results.length) {
          const recorded=await this.store.acceptResults(this.operation,spec.results);
          for(const result of recorded)this.manager.trace({event:'tool_result_recorded',chat:this.key,operationId:this.operation.id,generation:this.generation,toolCallId:result.id,reused:!result.newlyRecorded});
          this.operation={...this.operation,phase:'tool_results_received',receipts:[...this.operation.receipts,...spec.results.map(result=>result.id)]};
          await this.store.record(this.operation);
        } else {
          await this.store.reserve(this.operation);
          this.generation=this.operation.generation;
          this.operation.configurationRef=await this.store.saveConfiguration(this.operation,spec);
          await this.store.record(this.operation);
          if(recoveredResults?.length)await this.store.historical(this.operation,recoveredResults);
          this.manager.trace({event:'turn_reserved',chat:this.key,operationId:this.operation.id,generation:this.generation});
        }
      } catch(e) {if(e.code!=='tool_result_conflict')this.close();throw storageError(e);}
      finally {this.preparing=false;}
    }
    if(this.closed||this.manager.closed||signal?.aborted){
      const reserved=this.store&&this.operation?.phase==='submitting'
        &&!this.operation.receipts.length&&!this.operation.tools?.length;
      this.close();
      if(reserved){
        try {await this.store.release(this.operation);this.operation=null;}
        catch {throw outcomeUnknown();}
      }
      throw new BridgeError(499,'cancelled','Cancelled by the client.');
    }
    if(!this.store&&!spec.results.length)this.generation=this.operation.generation;
    if(spec.results.length&&!this.store)this.operation={...this.operation,phase:'tool_results_received',receipts:[...this.operation.receipts,...spec.results.map(result=>result.id)]};
    this.spec=spec;
    clearTimeout(this.expire);
    this.view=packResponse(spec,()=>this.fail(new BridgeError(499,'cancelled','Cancelled by the client.')));
    const view=this.view;
    this.signal=signal;
    this.abort=()=>this.fail(new BridgeError(499,'cancelled','Cancelled by the client.'));
    signal?.addEventListener('abort',this.abort,{once:true});
    if(signal?.aborted){this.abort();return view.response;}
    this.expire=setTimeout(()=>this.fail(new BridgeError(504,'native_timeout','WorkBuddy CLI did not finish the turn in time.')),turnMs);
    this.expire.unref?.();
    if(spec.results.length) {
      const lastResult=spec.results.at(-1);
      for(const item of spec.results){
        const call=this.pending.get(item.id);
        this.pending.delete(item.id);
        this.manager.calls.delete(item.id);
        this.manager.rememberConsumed(item.id,this.key,this.scope,receiptDigest({id:item.id,content:item.content,isError:item.isError===true}),receiptDigest({name:call.name,args:call.args}));
        const context=item===lastResult&&spec.resultContext.length
          ? [{type:'text',text:'Additional context supplied by the caller for this tool round:'},...spec.resultContext]
          : [];
        const content=[...item.content,...context].map(part=>part.type==='image'
          ? {type:'image',data:part.source.data,mimeType:part.source.media_type} : part);
        write(call.res,{content,isError:item.isError});
        if(this.store){try{await this.store.forwarded(this.operation,item.id,receiptDigest(spec.resultContext));}catch(e){this.fail(storageError(e));return view.response;}}
        this.manager.trace({event:'tool_result_forwarded',chat:this.key,operationId:this.operation.id,generation:this.generation,toolCallId:item.id,nativeAcknowledgement:null});
      }
      this.scheduleTools();
    } else {
      this.toolRound=false;
      this.turnUsage={requestId:null,total:null,reported:emptyUsage};
      const prompt=this.history?spec.messages.slice(this.history.length):initialPrompt(spec.messages);
      const parts=prompt.flatMap(x=>typeof x.content==='string'?[{type:'text',text:x.content}]:x.content);
      this.operation.submission={attemptedAt:new Date().toISOString(),nativeAcceptedAt:null};
      if(this.store)await this.store.record(this.operation);
      const packet=JSON.stringify({type:'user',session_id:'',message:{role:'user',content:parts},parent_tool_use_id:null});
      this.manager.trace({event:'prompt_submitted',chat:this.key,nativeSessionId:this.nativeId,operationId:this.operation.id,generation:this.generation,resumed:!!this.resuming,addedMessages:prompt.length,
        historicalMessages:this.history?0:Math.max(0,spec.messages.length-1),bytes:Buffer.byteLength(packet)});
      if(this.closed)return view.response;
      this.historicalClaims=(recoveredResults??[]).map(result=>({id:result.id,
        previous:this.manager.rememberConsumed(result.id,this.key,this.scope,receiptDigest({id:result.id,content:result.content,isError:result.isError===true}))}));
      this.child.stdin.write(packet+'\n');
      this.manager.trace({event:'cli_input_written',chat:this.key,operationId:this.operation.id,generation:this.generation,nativeSessionId:this.nativeId,localSubmissionOnly:true,incremental:!!this.history,fullHistoryImport:!this.history&&spec.messages.length>1});
    }
    return view.response;
  }
  async onEvent(item) {
    if(this.closed)return;
    if(item.type==='system'&&item.subtype==='init'&&item.model!==this.spec.model){
      return this.fail(new BridgeError(502,'native_model_mismatch','The official CLI did not select the requested WorkBuddy model.'));
    }
    if(item.type==='system'&&item.subtype==='init'&&this.durable&&item.session_id!==this.nativeId) {
      return this.fail(new BridgeError(409,'native_session_mismatch','WorkBuddy CLI did not confirm the requested session.'));
    }
    if(this.resuming&&item.type==='user'&&item.isReplay===true){this.resuming=false;}
    if(this.resuming&&item.type==='result'&&!item.is_error&&!item._meta?.['codebuddy.ai/turnUsage']) return;
    if(item.type==='system'&&item.subtype==='usage_update') {
      this.readTurnUsage(item._meta?.['codebuddy.ai/turnUsage']);
    }
    if(!this.view)return;
    const event=item.event;
    if(item.type==='stream_event'&&event?.type==='content_block_delta'){
      if(event.delta?.type==='text_delta')this.view.delta('text',event.delta.text);
      if(event.delta?.type==='thinking_delta')this.view.delta('thinking',event.delta.thinking);
      if(event.delta?.type==='signature_delta')this.view.signature(event.delta.signature);
    }
    if(item.type!=='result'||this.completing)return;
    this.manager.trace({event:'native_terminal_result',chat:this.key,operationId:this.operation?.id??null,generation:this.generation,nativeSessionId:this.nativeId,success:!item.is_error&&item.subtype==='success'});
    if(item.is_error||item.subtype!=='success'){
      const error=nativeError(item,this.stderr);
      if(this.store&&this.operation){
        this.completing=true;this.operation.nativeEvidence={kind:'cli_result_error',code:error.code,status:error.status,upstreamCode:error.upstreamCode,retryable:error.retryable,observedAt:new Date().toISOString(),receiptAcknowledgement:null};
        await this.store.record(this.operation);if(error.code==='upstream_quota')await this.store.quotaHandoff(this.operation);this.completing=false;
      }
      return this.fail(error,true);
    }
    if(this.pending.size)return this.fail(new BridgeError(502,'native_tool_state','WorkBuddy ended while a relay tool was pending.'));
    if(!this.view.text&&typeof item.result==='string')this.view.delta('text',item.result);
    this.readTurnUsage(item._meta?.['codebuddy.ai/turnUsage']);
    const cumulative=sanitizeUsage(item.usage);
    if(!this.turnUsage.total&&cumulative&&this.sessionUsage) {
      this.turnUsage.total=usageDifference(cumulative,this.sessionUsage);
    }
    this.sessionUsage=cumulative;
    if(this.turnUsage.requestId) {
      this.finishedTurns.add(this.turnUsage.requestId);
      if(this.finishedTurns.size>maxFinishedTurns) this.finishedTurns.delete(this.finishedTurns.values().next().value);
    }
    this.history=[...this.spec.messages,this.view.assistant()];
    this.toolRound=false;
    if(this.store&&this.operation) {
      this.completing=true;
      if(this.turnUsage?.total)this.view.usage(usageDifference(this.turnUsage.total,this.turnUsage.reported));
      const responseRef=await this.store.response(this.operation,this.view.snapshot('stop'));
      const checkpoint={version:1,schemaVersion:2,sessionId:this.nativeId,operationId:this.operation.id,generation:this.generation,responseRef,length:this.history.length,
        digest:hash(this.history),sessionUsage:this.sessionUsage,finishedTurns:[...this.finishedTurns],
        receipts:[...(this.store.checkpoint?.receipts??[]),...this.operation.historicalReceipts,...this.operation.receipts].slice(-maxConsumedCalls)};
      this.operation.phase='cli_finished';
      this.operation.nativeEvidence={kind:'cli_result_success',observedAt:new Date().toISOString(),receiptAcknowledgement:null};
      this.operation.checkpointCandidate=checkpoint;
      await this.store.record(this.operation);
      this.manager.trace({event:'before_checkpoint'});
      await this.store.finish(checkpoint);
      this.store.checkpoint=checkpoint;
      this.completing=false;
      if(this.closed)return;
    }
    this.operation=null;
    this.finishView('stop');
    this.turnUsage=null;
  }
  readTurnUsage(frame){
    if(frame?.version!==1||frame.scope!=='turn'||!['stage','snapshot'].includes(frame.kind)
       ||typeof frame.requestId!=='string'||this.finishedTurns.has(frame.requestId)||!this.turnUsage) return;
    if(this.resuming&&frame.kind==='snapshot')return;
    const usage=sanitizeUsage(frame.total?.usage);
    if(!usage||this.turnUsage.requestId&&this.turnUsage.requestId!==frame.requestId) return;
    this.turnUsage.requestId=frame.requestId;
    if(this.operation)this.operation.nativeRequestId=frame.requestId;
    const previous=this.turnUsage.total??emptyUsage;
    this.turnUsage.total=Object.fromEntries(Object.entries(usage).map(([field,value])=>[field,Math.max(value,previous[field])]));
  }
  finishView(reason){
    const view=this.view;
    const usage=this.turnUsage;
    if(view&&usage?.total) {
      view.usage(usageDifference(usage.total,usage.reported));
      usage.reported=usage.total;
    }
    this.releaseView();
    view?.finish(reason);
    this.expire=setTimeout(()=>this.close(),idleMs);
    this.expire.unref?.();
  }
  releaseView(){
    clearTimeout(this.expire);
    this.signal?.removeEventListener('abort',this.abort);
    this.view=null;
    this.signal=null;
  }
  fail(error,confirmedTerminal=false){
    if(this.closed)return;
    if(confirmedTerminal&&this.operation)this.operation.nativeEvidence={kind:'cli_result_error',code:error.code,status:error.status,upstreamCode:error.upstreamCode,retryable:error.retryable,observedAt:new Date().toISOString(),receiptAcknowledgement:null};
    if(confirmedTerminal&&error.code==='upstream_quota') this.manager.quotaEnded.add(this.key);
    this.view?.error(error);
    const beforeTools=this.operation?.phase==='submitting'
      &&!this.pending.size&&!this.operation.receipts.length&&!this.operation.tools?.length;
    const safeCancellation=error.code==='cancelled'&&beforeTools;
    const safeFailure=confirmedTerminal&&beforeTools;
    if(safeCancellation||safeFailure)for(const {id,previous} of this.historicalClaims){
      this.manager.restoreConsumed(id,this.key,previous);
    }
    this.close(error.code);
    if(this.store&&(safeCancellation||safeFailure)){
      const task=safeCancellation?this.store.cancel(this.operation):this.store.fail(this.operation,error.code);
      const cleanup=task.catch(()=>{}).finally(()=>this.manager.cleanups.delete(this.key));
      this.manager.cleanups.set(this.key,cleanup);
    }
  }
  async shutdown(){
    if(this.child&&this.child.exitCode===null&&this.child.signalCode===null) {
      let timer;
      const exited=new Promise(resolve=>this.child.once('close',resolve));
      this.child.stdin.end();
      await Promise.race([exited,new Promise(resolve=>{timer=setTimeout(resolve,1500)})]);
      clearTimeout(timer);
    }
    this.close();
  }
  close(reason='bridge_closed'){
    if(this.closed){this.removeRuntime();return this.retirement;}
    this.closed=true;
    if(this.store&&this.operation){this.retirement=this.store.retire(this.operation,reason).catch(error=>{this.manager.trace({event:'writer_retirement_failed',chat:this.key,operationId:this.operation?.id??null,code:error.code??'state_write_failed'});return false;});this.manager.retirements.set(this.key,this.retirement);this.retirement.finally(()=>{if(this.manager.retirements.get(this.key)===this.retirement)this.manager.retirements.delete(this.key);});}
    this.view?.error(new BridgeError(499,'cancelled','The WorkBuddy session was closed.'));
    this.releaseView();
    clearTimeout(this.toolTimer);
    for(const [id,c] of this.pending){
      this.manager.calls.delete(id);
      if(!c.res.destroyed)c.res.writeHead(409).end();
    }
    if(this.manager.sessions.get(this.key)===this)this.manager.sessions.delete(this.key);
    this.child?.kill();
    this.server?.closeAllConnections();
    this.server?.close();
    this.removeRuntime();
    return this.retirement;
  }
  removeRuntime(){
    if(this.runtimeDir&&dirname(resolve(this.runtimeDir))===resolve(tmpdir())&&basename(this.runtimeDir).startsWith('wb-native-')) {
      rm(this.runtimeDir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
    }
  }
}
function write(res,value){
  if(!res.destroyed)res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
}
function prefix(history, messages) {
  return history&&history.length<messages.length&&hash(history)===hash(messages.slice(0,history.length));
}

function completedToolRound(spec) {
  const calls=spec.messages.findLast(message=>message.role==='assistant')?.calls;
  const results=new Set(spec.results.map(result=>result.id));
  return calls?.length===spec.results.length&&results.size===calls.length
    && new Set(calls.map(call=>call.id)).size===calls.length
    && calls.every(call=>typeof call.id==='string'&&call.id&&results.has(call.id));
}

export function createNativeBridge(site,{cli=sourceCli,stateRoot,trace=()=>{}}={}) {
  const consumed=new Map();
  const counts={clientRequests:0,recoveryInspections:0,cliInputWrites:0,toolCallsExposed:0,toolResultsRecorded:0,toolResultsReused:0,toolResultsForwarded:0,nativeTerminalResults:0,fullHistoryImports:0,incrementalSubmissions:0};
  const emit=event=>{
    const field={cli_input_written:'cliInputWrites',tool_call_exposed:'toolCallsExposed',tool_result_forwarded:'toolResultsForwarded',native_terminal_result:'nativeTerminalResults'}[event.event];
    if(field)counts[field]++;
    if(event.event==='tool_result_recorded')counts[event.reused?'toolResultsReused':'toolResultsRecorded']++;
    if(event.event==='cli_input_written'){if(event.fullHistoryImport)counts.fullHistoryImports++;if(event.incremental)counts.incrementalSubmissions++;}
    try{trace({provider:site,...event});}catch{}
  };
  const root=stateRoot??(cli===sourceCli?join(process.env.XDG_STATE_HOME||join(homedir(),'.local','state'),'magpie','workbuddy-native',site):null);
  const manager={site,cli,trace:emit,closed:false,store:root?createSessionStore(root):null,sessions:new Map(),calls:new Map(),cleanups:new Map(),retirements:new Map(),quotaEnded:new Set(),rememberConsumed(id,key,scope,resultDigest,inputDigest){
    const previous=consumed.get(id);
    consumed.set(id,{key,scope,resultDigest:resultDigest??null,inputDigest:inputDigest??null});
    if(consumed.size>maxConsumedCalls) consumed.delete(consumed.keys().next().value);
    return previous;
  },restoreConsumed(id,key,previous){
    if(consumed.get(id)?.key!==key)return;
    if(previous)consumed.set(id,previous);
    else consumed.delete(id);
  }};
  async function nativeFetch(input,init,auth){
    const request=input instanceof Request?input:null;
    const url=request?.url??String(input);
    const headers=new Headers(init?.headers??request?.headers);
    const signal=init?.signal??request?.signal;
    if(signal?.aborted)throw new BridgeError(499,'cancelled','Cancelled by the client.');
    const raw=init?.body??await request?.clone().text();
    const control=headers.get('x-workbuddy-recovery');
    if(control){
      const sessionId=headers.get('x-magpie-workbuddy-session')||headers.get('x-magpie-session')||headers.get('x-session-id');
      try{if(control==='inspect')return Response.json(await nativeFetch.inspect({auth,sessionId}));
        if(control!=='reconcile')throw new BridgeError(400,'unsupported_recovery','Use inspect or reconcile.');
        const body=JSON.parse(typeof raw==='string'?raw:new TextDecoder().decode(raw));
        return Response.json(await nativeFetch.reconcile({...body.recovery,auth,sessionId}));
      }catch(e){if(e instanceof SyntaxError)throw new BridgeError(400,'invalid_recovery_request','Recovery expects a JSON object.');throw e instanceof BridgeError?e:storageError(e);}
    }
    counts.clientRequests++;
    let spec=parseRequest(url,raw);
    const identity=hash(site,auth?.uid,auth?.domain,auth?.enterpriseId,auth?.access??auth?.key);
    const namedScope=headers.get('x-magpie-workbuddy-session')||headers.get('x-magpie-session')||headers.get('x-session-id');
    const scope=namedScope||hash(spec.system,spec.messages[0]);
    const durable=!!(manager.store&&namedScope&&auth?.uid&&auth.type==='oauth');
    const runtimeKey=runtimeFingerprint(site,auth,spec);
    const key=durable?hash(site,auth.uid,auth.domain,auth.enterpriseId,scope)
      :hash(identity,scope,spec.model,spec.effort,spec.system,spec.maxTokens,spec.thinking);
    const handoffScope=hash(site,auth?.domain,auth?.enterpriseId,scope);
    if(spec.results.length){
      for(const result of spec.results){const prior=consumed.get(result.id);const actual=receiptDigest({id:result.id,content:result.content,isError:result.isError===true});if(prior?.scope===scope&&prior.resultDigest&&prior.resultDigest!==actual)throw new BridgeError(409,'tool_result_conflict','The same tool ID has a different recorded result.');}
      const incomingCalls=spec.messages.flatMap(message=>message.calls??[]);
      for(const result of spec.results){const call=incomingCalls.find(c=>c.id===result.id),prior=consumed.get(result.id);if(call&&prior?.scope===scope&&prior.inputDigest&&prior.inputDigest!==receiptDigest({name:call.name,args:call.args}))throw new BridgeError(409,'tool_input_conflict','The tool ID has different original arguments.');const live=manager.calls.get(result.id)?.pending.get(result.id);if(call&&live&&receiptDigest({name:live.name,args:live.args})!==receiptDigest({name:call.name,args:call.args}))throw new BridgeError(409,'tool_input_conflict','The tool ID has different original arguments.');}
      if(manager.store)await manager.store.verifyHandoff(handoffScope,key,spec.results,incomingCalls).catch(e=>{throw storageError(e);});
      if(manager.store)await manager.store.checkResults(key,spec.results,incomingCalls).catch(e=>{throw storageError(e);});
    }
    if(manager.closed){
      if(spec.results.length&&spec.results.every(result=>consumed.get(result.id)?.key===key)){
        throw new BridgeError(409,'tool_result_already_consumed','WorkBuddy already accepted this tool result.');
      }
      throw new BridgeError(499,'cancelled','The WorkBuddy bridge is closed.');
    }
    await manager.cleanups.get(key);
    if(manager.closed||signal?.aborted)throw new BridgeError(499,'cancelled','Cancelled before the official WorkBuddy CLI started.');
    let recoveredResults;
    if(spec.results.length) {
      const session=manager.calls.get(spec.results[0].id);
      if(session?.key===key&&spec.results.every(result=>manager.calls.get(result.id)===session)
         && (namedScope||prefix(session.history,spec.messages))) {
        // Explicit session identity and live call ownership survive client-side
        // history pruning. Full history still gates native session restoration.
        // The CLI keeps the tools advertised when this turn began. The next
        // user turn will compare its tool list before reusing this session.
        if(init?.authorizeNativeModel)await init.authorizeNativeModel(session.spec.model);
        return session.begin({...spec,model:session.spec.model,tools:session.spec.tools,system:session.spec.system,effort:session.spec.effort,maxTokens:session.spec.maxTokens,thinking:session.spec.thinking},signal);
      }
      // After a restart, completed calls supplied in the transcript can be used as
      // context even though their original CLI is gone. Never reassign a live call.
      if(spec.results.some(result=>consumed.get(result.id)?.key===key&&!consumed.get(result.id)?.reconciledForContext)) {
        throw new BridgeError(409,'tool_result_already_consumed','WorkBuddy already accepted this tool result.');
      }
      const foreignReceipt=result=>{
        const receipt=consumed.get(result.id);
        if(receipt?.key===key&&receipt.reconciledForContext)return false;
        return receipt&&(!namedScope||receipt.scope!==scope||!manager.quotaEnded.has(receipt.key));
      };
      if(manager.sessions.has(key)||spec.results.some(result=>manager.calls.has(result.id)||foreignReceipt(result))||!completedToolRound(spec)) {
        throw new BridgeError(409,'tool_result_mismatch','Tool result is outside the active WorkBuddy session.');
      }
      recoveredResults=spec.results;
      spec={...spec,results:[],resultContext:[]};
    }
    let session=manager.sessions.get(key);
    let started=false;
    if(session?.view||session?.toolRound||session?.starting||session?.preparing)throw new BridgeError(409,'native_session_busy','A WorkBuddy response is already active.');
    if(session&&(!prefix(session.history,spec.messages)||session.runtimeKey!==runtimeKey)) {
      session.starting=true;
      await session.shutdown();
      session=null;
    }
    if(!session){
      if(manager.sessions.size>=maxSessions)throw new BridgeError(429,'native_pool_busy','The WorkBuddy CLI process pool is full.');
      session=new NativeSession(manager,key,spec,runtimeKey,durable);
      session.scope=scope;
      session.handoffScope=handoffScope;
      session.authorizeModel=init?.authorizeNativeModel;
      session.starting=true;
      manager.sessions.set(key,session);
      await session.start(auth,recoveredResults,signal);
      started=true;
      session.starting=false;
    }
    if(session.restoredConfiguration){spec={...spec,...session.restoredConfiguration};session.restoredConfiguration=null;}
    else if(!started&&init?.authorizeNativeModel)await init.authorizeNativeModel(spec.model);
    return session.begin(spec,signal,recoveredResults);
  }
  const recoveryKey=({auth,sessionId})=>{if(!manager.store||!auth?.uid||typeof sessionId!=='string'||!sessionId)throw new BridgeError(400,'recovery_identity_required','Recovery requires an account UID and a named client chat.');return hash(site,auth.uid,auth.domain,auth.enterpriseId,sessionId);};
  nativeFetch.inspect=async options=>{counts.recoveryInspections++;const key=recoveryKey(options);return manager.store.inspect(key,{includeResults:options.includeResults===true});};
  nativeFetch.reconcile=async options=>{if(options.action==='retire-unknown')throw new BridgeError(400,'local_recovery_required','Legacy retirement requires the local recovery command and independently verified evidence.');const key=recoveryKey(options);await manager.retirements.get(key);const result=await manager.store.reconcile(key,options);if(result.action==='use-recorded-results')for(const receipt of result.results){const previous=consumed.get(receipt.id);if(previous?.key===key)consumed.set(receipt.id,{...previous,reconciledForContext:true});}return result;};
  nativeFetch.stats=()=>({...counts,cliInternalUpstreamRequests:null,externalToolExecutions:null,unobservedReason:'The official CLI does not expose a complete HTTP counter; external tools execute in the caller.'});
  let closing;
  nativeFetch.close=()=>{if(closing)return closing;manager.closed=true;closing=Promise.all(new Set([...manager.sessions.values()].map(session=>session.close()).concat([...manager.cleanups.values()],[...manager.retirements.values()])));return closing;};
  return nativeFetch;
}
