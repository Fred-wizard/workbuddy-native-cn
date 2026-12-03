import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { packResponse, parseRequest } from './wire.mjs';

const require = createRequire(import.meta.url);
const relay = fileURLToPath(new URL('./relay.mjs', import.meta.url));
const idleMs = 5 * 60_000;
const turnMs = 3 * 60_000;
const toolBatchMs = 80;
const maxSessions = 12;
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export class BridgeError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this,{status,code});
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
  const details=[record?.result,record?.error?.message,...(Array.isArray(record?.errors)?record.errors:[]),stderr]
    .filter(x=>typeof x==='string').join(' ');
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
  constructor(manager, key, spec) {
    this.manager=manager;
    this.key=key;
    this.spec=spec;
    this.pending=new Map();
    this.queued=[];
    this.secret=randomBytes(24).toString('hex');
    this.history=null;
    this.toolRound=false;
  }
  async start(auth) {
    const { spec }=this;
    this.dir=await mkdtemp(join(tmpdir(),'wb-native-'));
    try {
      const profile=join(this.dir,'profile'), cwd=join(this.dir,'workspace');
      await mkdir(profile);await mkdir(cwd);
      const env=credentialEnv(this.manager.site,auth,profile);
      if(spec.maxTokens)env.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS=String(spec.maxTokens);
      this.server=createServer((req,res)=>this.onTool(req,res));
      await new Promise((ok,reject)=>{
        this.server.once('error',reject);
        this.server.listen(0,'127.0.0.1',ok);
      });
      const node=process.env.MAGPIE_WORKBUDDY_NODE||'node';
      const mcp=join(this.dir,'mcp.json');
      const addr='http://127.0.0.1:'+this.server.address().port;
      await writeFile(mcp,JSON.stringify({mcpServers:spec.tools.length?{relay:{
        type:'stdio',command:node,args:[relay,addr,this.secret],alwaysLoad:true,
      }}:{}}));
      const args=[this.manager.cli(),'-p','--input-format','stream-json','--output-format','stream-json',
        '--include-partial-messages','--verbose','--model',spec.model,'--fallback-model',spec.model,
        '--permission-mode','dontAsk','--tools','','--strict-mcp-config','--mcp-config',mcp,
        '--setting-sources','','--no-session-persistence'];
      if(spec.tools.length)args.push('--allowedTools',spec.tools.map(x=>'mcp__relay__'+x.name).join(','));
      if(spec.effort)args.push('--effort',spec.effort);
      if(spec.thinking==='disabled')env.MAX_THINKING_TOKENS='0';
      if(spec.system){
        const systemFile=join(this.dir,'instructions.txt');
        await writeFile(systemFile,spec.system);
        args.push('--system-prompt-file',systemFile);
      }
      this.child=spawn(node,args,{cwd,env,stdio:['pipe','pipe','pipe'],windowsHide:true});
      this.child.stdin.on('error',()=>{});
      this.stderr='';
      this.child.stderr.on('data',b=>{this.stderr=(this.stderr+String(b)).slice(-6000);});
      const lines=createInterface({input:this.child.stdout});
      lines.on('line',l=>{let item;try{item=JSON.parse(l);}catch{return;}this.onEvent(item);});
      this.child.once('error',()=>this.fail(new BridgeError(503,'native_cli_unavailable','Could not start the official WorkBuddy CLI.')));
      this.child.once('close',()=>{if(!this.closed)this.fail(nativeError(null,this.stderr));});
    } catch(e) {
      this.close();
      if(e instanceof BridgeError)throw e;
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
    this.toolTimer=setTimeout(()=>{
      this.toolTimer=null;
      if(!this.view||!this.queued.length)return;
      const calls=this.queued.splice(0);
      for(const c of calls){c.sent=true;this.view.tool(c);}
      this.toolRound=true;
      this.history=[...this.spec.messages,this.view.assistant()];
      this.finishView('tool_calls');
    },toolBatchMs);
  }
  begin(spec,signal) {
    if(this.closed)throw new BridgeError(409,'native_session_closed','WorkBuddy session is no longer available.');
    if(this.view)throw new BridgeError(409,'native_session_busy','A WorkBuddy response is already active.');
    this.spec=spec;
    clearTimeout(this.expire);
    this.view=packResponse(spec,()=>this.close());
    const view=this.view;
    this.signal=signal;
    this.abort=()=>this.fail(new BridgeError(499,'cancelled','Cancelled by the client.'));
    signal?.addEventListener('abort',this.abort,{once:true});
    if(signal?.aborted){this.abort();return view.response;}
    this.expire=setTimeout(()=>this.fail(new BridgeError(504,'native_timeout','WorkBuddy CLI did not finish the turn in time.')),turnMs);
    this.expire.unref?.();
    if(spec.results.length) {
      const ids=new Set(spec.results.map(x=>x.id));
      const offered=[...this.pending.values()].filter(c=>c.sent);
      if(!this.toolRound||ids.size!==spec.results.length||offered.length!==ids.size||offered.some(c=>!ids.has(c.id))){
        this.fail(new BridgeError(409,'tool_result_mismatch','Tool results must match the active WorkBuddy tool batch.'));
        return view.response;
      }
      const lastResult=spec.results.at(-1);
      for(const item of spec.results){
        const call=this.pending.get(item.id);
        this.pending.delete(item.id);
        this.manager.calls.delete(item.id);
        const context=item===lastResult&&spec.resultContext.length
          ? [{type:'text',text:'Additional context supplied by the caller for this tool round:'},...spec.resultContext]
          : [];
        const content=[...item.content,...context].map(part=>part.type==='image'
          ? {type:'image',data:part.source.data,mimeType:part.source.media_type} : part);
        write(call.res,{content,isError:item.isError});
      }
      this.scheduleTools();
    } else {
      this.toolRound=false;
      const prompt=this.history ? spec.messages.slice(this.history.length)
        : spec.messages.length===1 ? spec.messages : [{role:'user',content:
          'Continue this conversation using the following client-supplied transcript. Earlier actions are historical.\n'+JSON.stringify(spec.messages)}];
      const parts=prompt.flatMap(x=>typeof x.content==='string'?[{type:'text',text:x.content}]:x.content);
      this.child.stdin.write(JSON.stringify({type:'user',session_id:'',message:{role:'user',content:parts},parent_tool_use_id:null})+'\n');
    }
    return view.response;
  }
  onEvent(item) {
    if(this.closed)return;
    if(item.type==='system'&&item.subtype==='init'&&item.model!==this.spec.model){
      return this.fail(new BridgeError(502,'native_model_mismatch','The official CLI did not select the requested WorkBuddy model.'));
    }
    if(!this.view)return;
    const event=item.event;
    if(item.type==='stream_event'&&event?.type==='content_block_delta'){
      if(event.delta?.type==='text_delta')this.view.delta('text',event.delta.text);
      if(event.delta?.type==='thinking_delta')this.view.delta('thinking',event.delta.thinking);
      if(event.delta?.type==='signature_delta')this.view.signature(event.delta.signature);
    }
    if(item.type!=='result')return;
    if(item.is_error||item.subtype!=='success')return this.fail(nativeError(item,this.stderr));
    if(this.pending.size)return this.fail(new BridgeError(502,'native_tool_state','WorkBuddy ended while a relay tool was pending.'));
    if(!this.view.text&&typeof item.result==='string')this.view.delta('text',item.result);
    this.view.usage(item.usage);
    this.history=[...this.spec.messages,this.view.assistant()];
    this.toolRound=false;
    this.finishView('stop');
  }
  finishView(reason){
    const view=this.view;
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
  fail(error){
    this.view?.error(error);
    this.close();
  }
  close(){
    if(this.closed)return;
    this.closed=true;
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
    if(this.dir&&dirname(resolve(this.dir))===resolve(tmpdir())&&basename(this.dir).startsWith('wb-native-')) {
      rm(this.dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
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

export function createNativeBridge(site,{cli=sourceCli}={}) {
  const manager={site,cli,sessions:new Map(),calls:new Map()};
  async function nativeFetch(input,init,auth){
    const request=input instanceof Request?input:null;
    const url=request?.url??String(input);
    const headers=new Headers(init?.headers??request?.headers);
    const signal=init?.signal??request?.signal;
    let spec=parseRequest(url,init?.body??await request?.clone().text());
    const identity=hash(site,auth?.uid,auth?.domain,auth?.enterpriseId,auth?.access??auth?.key);
    const scope=headers.get('x-magpie-workbuddy-session')||headers.get('x-magpie-session')
      ||headers.get('x-session-id')||hash(spec.system,spec.messages[0]);
    const key=hash(identity,scope,spec.model,spec.effort,spec.system,spec.maxTokens,spec.thinking);
    if(spec.results.length) {
      const session=manager.calls.get(spec.results[0].id);
      if(session?.key===key&&spec.results.every(result=>manager.calls.get(result.id)===session)
         && hash(session.spec.tools)===hash(spec.tools)&&prefix(session.history,spec.messages)) {
        return session.begin(spec,signal);
      }
      // After a restart, completed calls supplied in the transcript can be used as
      // context even though their original CLI is gone. Never reassign a live call.
      if(manager.sessions.has(key)||spec.results.some(result=>manager.calls.has(result.id))||!completedToolRound(spec)) {
        throw new BridgeError(409,'tool_result_mismatch','Tool result is outside the active WorkBuddy session.');
      }
      spec={...spec,results:[],resultContext:[]};
    }
    let session=manager.sessions.get(key);
    if(session?.view||session?.toolRound||session?.starting)throw new BridgeError(409,'native_session_busy','A WorkBuddy response is already active.');
    if(session&&(!prefix(session.history,spec.messages)||hash(session.spec.tools)!==hash(spec.tools))) {
      session.close();
      session=null;
    }
    if(!session){
      if(manager.sessions.size>=maxSessions)throw new BridgeError(429,'native_pool_busy','The WorkBuddy CLI process pool is full.');
      session=new NativeSession(manager,key,spec);
      session.starting=true;
      manager.sessions.set(key,session);
      await session.start(auth);
      session.starting=false;
    }
    return session.begin(spec,signal);
  }
  nativeFetch.close=()=>{for(const session of manager.sessions.values())session.close();};
  return nativeFetch;
}
