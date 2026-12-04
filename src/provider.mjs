import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createNativeBridge,BridgeError} from './native.mjs';
import {parseRequest} from './wire.mjs';

const require=createRequire(import.meta.url);
const spec='@magpie-community/opencode-workbuddy-auth';
const published=await import(pathToFileURL(join(dirname(require.resolve(spec)),'index.mjs')));

export function provider(site){
  const original=site==='workbuddy'?published.WorkBuddyAuthPlugin:published.WorkBuddyAIAuthPlugin;
  const bridge=createNativeBridge(site);
  return async context=>{
    const base=await original(context);
    const originalAuth=base.auth;
    return {...base,auth:{
      ...originalAuth,
      options:originalAuth.options?.filter(x=>!/hide.*(?:dsh|harness)/i.test(x.key)),
      async loader(getAuth, opts){
        const retained=await originalAuth.loader(getAuth,opts);
        return {...retained,async fetch(input,init){
          try{
            const req=input instanceof Request?input:null;
            const url=req?.url??String(input);
            if(!/\/(?:chat\/completions|messages)\/?(?:\?|$)/i.test(url)){
              if(retained.fetch)return retained.fetch(input,init);
              throw new BridgeError(400,'unsupported_endpoint','Use Chat Completions or Messages for native generation.');
            }
            const raw=init?.body??await req?.clone().text();
            const recoveryControl=new Headers(init?.headers??req?.headers).get('x-workbuddy-recovery');
            if(!recoveryControl)parseRequest(url,raw);
            const auth=await getAuth();
            const authorizeNativeModel=async modelId=>{if(site==='workbuddy-ai'){
              const list=await base.provider.models({id:site,models:{}},{auth});
              const model=list?.[modelId];if(model?.free!==true||model.rate!==0)throw new BridgeError(403,'free_model_required','The international native provider requires a current zero-rate model.');
            }};
            return await bridge(input,{...init,body:raw,authorizeNativeModel},auth);
          }catch(error){
            const safe=error instanceof BridgeError?error:new BridgeError(502,'native_adapter_failed','WorkBuddy request could not be prepared.');
            return Response.json({type:'error',error:{type:safe.status===429?'rate_limit_error':'api_error',code:safe.code,message:safe.message,
              ...(safe.upstreamCode!==undefined&&{upstream_code:safe.upstreamCode}),
              ...(typeof safe.retryable==='boolean'&&{retryable:safe.retryable})}},{status:safe.status});
          }
        }};
      },
    }};
  };
}
